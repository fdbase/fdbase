package com.fdbase.mobile.feature.voicecapture

import androidx.lifecycle.ViewModel
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.model.AudioRouteKind
import com.fdbase.mobile.core.model.CaptureAudioSegmentInfo
import com.fdbase.mobile.core.model.CaptureSessionInfo
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.HardwareEffectsStatus
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.model.PromotedMeetingInfo
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.network.CaptureSessionSyncClient
import com.fdbase.mobile.core.network.CreateCaptureSessionRequest
import com.fdbase.mobile.core.network.FinalizeCaptureSessionRequest
import com.fdbase.mobile.core.network.PromoteMeetingRequest
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.network.UploadCaptureSegmentRequest
import com.fdbase.mobile.core.network.UploadedAudioBlobInfo
import com.fdbase.mobile.core.voicecapture.AndroidAudioRouteMonitor
import com.fdbase.mobile.core.voicecapture.AudioFingerprint
import com.fdbase.mobile.core.voicecapture.AudioFocusController
import com.fdbase.mobile.core.voicecapture.AudioFocusEvent
import com.fdbase.mobile.core.voicecapture.AudioInputDevice
import com.fdbase.mobile.core.voicecapture.AudioInputSource
import com.fdbase.mobile.core.voicecapture.AudioRouteMonitor
import com.fdbase.mobile.core.voicecapture.ForegroundCaptureNotification
import com.fdbase.mobile.core.voicecapture.HardwareAudioEffectsController
import com.fdbase.mobile.core.voicecapture.MicrophoneForegroundController
import com.fdbase.mobile.core.voicecapture.SealedAudioSegment
import com.fdbase.mobile.core.voicecapture.StorageSpaceProvider
import com.fdbase.mobile.core.voicecapture.VoiceCaptureEngine
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

@OptIn(ExperimentalCoroutinesApi::class)
class VoiceCaptureViewModelTest {

    private class FakeSyncClient(
        var failBlobWith403: Boolean = false,
    ) : CaptureSessionSyncClient {
        var createCount: Int = 0
        var lastFinalizeRequest: FinalizeCaptureSessionRequest? = null
        var lastPromoteRequest: PromoteMeetingRequest? = null

        override suspend fun createCaptureSession(
            endpoint: ServerEndpoint,
            request: CreateCaptureSessionRequest,
        ): AppResult<CaptureSessionInfo> {
            createCount++
            return AppResult.Success(CaptureSessionInfo(id = "cs_vm_1", spaceSlug = request.spaceSlug))
        }

        override suspend fun uploadAudioSegmentFile(
            endpoint: ServerEndpoint,
            spaceSlug: String,
            relPath: String,
            audioFile: File,
            mimeType: String,
        ): AppResult<UploadedAudioBlobInfo> {
            if (failBlobWith403) {
                return AppResult.Failure(
                    HumanErrorPresenter.present(
                        ErrorCause.Problem(
                            ProblemError(status = 403, code = "forbidden", title = "Forbidden", detail = "no write access"),
                        ),
                        ErrorLocale.ZH,
                    ),
                )
            }
            return AppResult.Success(
                UploadedAudioBlobInfo(
                    vfsFileId = "44444444-4444-4444-8444-444444444444",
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
        ): AppResult<CaptureAudioSegmentInfo> = AppResult.Success(
            CaptureAudioSegmentInfo(
                id = "seg_1",
                sessionId = sessionId,
                seqNo = request.seqNo,
                startMs = request.startMs,
                endMs = request.endMs,
                sha256 = request.sha256,
                vfsFileId = request.vfsFileId,
            ),
        )

        override suspend fun finalizeCaptureSession(
            endpoint: ServerEndpoint,
            sessionId: String,
            request: FinalizeCaptureSessionRequest,
        ): AppResult<CaptureSessionInfo> {
            lastFinalizeRequest = request
            return AppResult.Success(
                CaptureSessionInfo(
                    id = sessionId,
                    status = "finalized",
                    meetingId = "mtg_personal_1",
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
            lastPromoteRequest = request
            return AppResult.Success(
                PromotedMeetingInfo(
                    id = "mtg_team_2",
                    spaceSlug = request.targetSpaceSlug,
                    promotedFromMeetingId = meetingId,
                ),
            )
        }
    }

    private fun buildEngine(
        tempDir: File,
        syncClient: CaptureSessionSyncClient,
        devices: List<AudioInputDevice> = listOf(AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE),
    ): VoiceCaptureEngine =
        VoiceCaptureEngine(
            storageRootDir = tempDir,
            foregroundController = object : MicrophoneForegroundController {
                override var isRunning: Boolean = false
                override fun startForegroundCapture(notification: ForegroundCaptureNotification): Boolean {
                    isRunning = true
                    return true
                }
                override fun updateNotification(notification: ForegroundCaptureNotification) = Unit
                override fun stopForegroundCapture() {
                    isRunning = false
                }
            },
            audioFocusController = object : AudioFocusController {
                override fun requestFocus(listener: (AudioFocusEvent) -> Unit): Boolean = true
                override fun abandonFocus() = Unit
            },
            audioRouteMonitor = object : AudioRouteMonitor {
                override fun currentInputDevice(): AudioInputDevice = devices.first()
                override fun availableInputDevices(): List<AudioInputDevice> = devices
                override fun startMonitoring(onRouteChanged: (AudioInputDevice) -> Unit) = Unit
                override fun stopMonitoring() = Unit
            },
            hardwareEffectsController = object : HardwareAudioEffectsController {
                override fun attach(audioSessionId: Int): HardwareEffectsStatus = HardwareEffectsStatus()
                override fun release() = Unit
            },
            audioInputSource = object : AudioInputSource {
                override val audioSessionId: Int = 11
                override var isCapturing: Boolean = false
                override fun start(sampleRateHz: Int, preferredDevice: AudioInputDevice?, onPcmFrame: (ByteArray) -> Unit): Boolean {
                    isCapturing = true
                    return true
                }
                override fun rebind(preferredDevice: AudioInputDevice): Boolean = true
                override fun stop() {
                    isCapturing = false
                }
            },
            syncClient = syncClient,
            storageSpaceProvider = object : StorageSpaceProvider {
                override fun usableBytes(directory: File): Long = 200L * 1024L * 1024L
            },
        )

    @Test
    fun `VoiceCaptureViewModel extends AndroidX ViewModel and supports personal space capture and promotion`(@TempDir tempDir: File) =
        runTest {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val vmScope = TestScope(dispatcher)
            val sync = FakeSyncClient()
            val engine = buildEngine(tempDir, sync)
            val vm = VoiceCaptureViewModel(
                endpoint = ServerEndpoint("srv-1", "https://box.example.com"),
                engine = engine,
                deviceId = "android-vm-test",
                sourceSpaceSlug = "personal-u1",
                scope = vmScope,
            )
            assertTrue(vm is ViewModel, "VoiceCaptureViewModel must inherit androidx.lifecycle.ViewModel")

            vm.startRecording(title = "1:1 Sync")
            vmScope.advanceUntilIdle()
            assertEquals(CaptureSessionState.RECORDING, vm.uiState.value.captureState)
            assertFalse(vm.uiState.value.canOpenPersonalPromotion)

            vm.finalizeRecording(title = "1:1 Sync")
            vmScope.advanceUntilIdle()
            assertEquals(CaptureSessionState.IDLE, vm.uiState.value.captureState)
            assertEquals(false, sync.lastFinalizeRequest?.consentAck)
            assertEquals("mtg_personal_1", vm.uiState.value.activeMeetingId)
            assertTrue(vm.uiState.value.canOpenPersonalPromotion)

            // Open explicit promotion sheet: current personal space is filtered out
            vm.openPromotionSheet(
                meetingId = "mtg_personal_1",
                targetSpaces = listOf(
                    SpaceSummary(id = "sp-p", slug = "personal-u1", name = "My Space"),
                    SpaceSummary(id = "sp-t", slug = "team-core", name = "Core Team"),
                ),
            )
            assertTrue(vm.uiState.value.promotionDraft.visible)
            assertEquals(listOf("team-core"), vm.uiState.value.promotionDraft.availableTargetSpaces.map { it.slug })
            assertEquals("team-core", vm.uiState.value.promotionDraft.selectedTargetSpaceSlug)

            vm.toggleStripRawAudio()
            vm.toggleRedactSpeakers()
            vm.updatePromotionNote("Weekly recap")
            vm.confirmExplicitPromotion()
            vmScope.advanceUntilIdle()

            assertNotNull(vm.uiState.value.promotionDraft.promotedResult)
            assertEquals("mtg_team_2", vm.uiState.value.promotionDraft.promotedResult?.id)
            assertEquals(true, sync.lastPromoteRequest?.stripRawAudio)
            assertEquals(true, sync.lastPromoteRequest?.redactSpeakers)
            assertEquals(false, sync.lastPromoteRequest?.includeVoiceprintMatches)
            assertEquals("Weekly recap", sync.lastPromoteRequest?.note)

            vm.close()
        }

    @Test
    fun `missing workspace-meetings plugin degrades cleanly to local-only capture without hitting remote endpoints`(@TempDir tempDir: File) =
        runTest {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val vmScope = TestScope(dispatcher)
            val sync = FakeSyncClient()
            val engine = buildEngine(tempDir, sync)
            val vm = VoiceCaptureViewModel(
                endpoint = ServerEndpoint("srv-1", "https://box.example.com"),
                engine = engine,
                deviceId = "android-vm-test",
                sourceSpaceSlug = "personal-u1",
                scope = vmScope,
                meetingsPluginInstalled = false,
            )

            assertFalse(vm.uiState.value.isMeetingsPluginInstalled)
            vm.startRecording(title = "Local Only")
            vmScope.advanceUntilIdle()
            assertEquals(CaptureSessionState.RECORDING, vm.uiState.value.captureState)
            assertEquals(0, sync.createCount, "Must not call remote capture-sessions when plugin is not installed")

            vm.finalizeRecording(title = "Local Only")
            vmScope.advanceUntilIdle()
            assertEquals(CaptureSessionState.IDLE, vm.uiState.value.captureState)
            assertFalse(vm.uiState.value.canOpenPersonalPromotion)
            vm.close()
        }

    @Test
    fun `input device switch and permanent upload failure retry update UI state cleanly`(@TempDir tempDir: File) =
        runTest {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val vmScope = TestScope(dispatcher)
            val btDevice = AudioInputDevice(id = 8, kind = AudioRouteKind.BLUETOOTH_BLE, label = "蓝牙耳机")
            val devices = listOf(AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE, btDevice)
            val sync = FakeSyncClient(failBlobWith403 = true)
            val engine = buildEngine(tempDir, sync, devices = devices)

            val wavFile = File(tempDir, "failed_seg.wav").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
            engine.uploadQueue.enqueue(
                SealedAudioSegment(
                    sessionId = "local-fail",
                    seqNo = 1,
                    startMs = 0L,
                    endMs = 10_000L,
                    durationMs = 10_000L,
                    sizeBytes = 4L,
                    sha256 = "a".repeat(64),
                    audioFingerprint = AudioFingerprint.ALL_ZERO_ENV32_V1,
                    filePath = wavFile.absolutePath,
                    speechRatio = 0.6,
                ),
                remoteSessionId = "cs_vm_1",
                spaceSlug = "personal-u1",
            )

            val vm = VoiceCaptureViewModel(
                endpoint = ServerEndpoint("srv-1", "https://box.example.com"),
                engine = engine,
                deviceId = "android-vm-test",
                sourceSpaceSlug = "personal-u1",
                scope = vmScope,
            )
            vmScope.advanceUntilIdle()

            // Device switch updates UI state
            vm.selectInputDevice(btDevice)
            vmScope.advanceUntilIdle()
            assertEquals(AudioRouteKind.BLUETOOTH_BLE, vm.uiState.value.activeRoute)
            assertEquals("蓝牙耳机", vm.uiState.value.activeDeviceLabel)

            // Flush hits 403 -> marked permanent failure, local WAV preserved
            vm.flushOfflineQueue()
            vmScope.advanceUntilIdle()
            assertEquals(1, vm.uiState.value.permanentFailedUploadCount)
            assertTrue(wavFile.exists())

            // Fix permission & manually retry -> succeeds and clears failure counter
            sync.failBlobWith403 = false
            vm.retryPermanentFailedUploads()
            vmScope.advanceUntilIdle()
            assertEquals(0, vm.uiState.value.permanentFailedUploadCount)
            assertEquals(0, vm.uiState.value.pendingUploadCount)
            assertFalse(wavFile.exists())

            vm.close()
        }

    @Test
    fun `finalizeRecording sends consentAck=true only when explicitly confirmed`(@TempDir tempDir: File) =
        runTest {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val vmScope = TestScope(dispatcher)
            val sync = FakeSyncClient()
            val engine = buildEngine(tempDir, sync)
            val vm = VoiceCaptureViewModel(
                endpoint = ServerEndpoint("srv-1", "https://box.example.com"),
                engine = engine,
                deviceId = "android-vm-test",
                sourceSpaceSlug = "personal-u1",
                scope = vmScope,
            )

            vm.startRecording(title = "Consent Check")
            vmScope.advanceUntilIdle()
            vm.finalizeRecording(title = "Consent Check", consentAck = true)
            vmScope.advanceUntilIdle()

            assertEquals(true, sync.lastFinalizeRequest?.consentAck)
            vm.close()
        }

    @Test
    fun `formatElapsedDuration formats mm ss and hh mm ss deterministically`() {
        assertEquals("00:00", formatElapsedDuration(0L))
        assertEquals("01:05", formatElapsedDuration(65_000L))
        assertEquals("01:02:03", formatElapsedDuration(3_723_000L))
    }
}
