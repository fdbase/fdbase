package com.fdbase.mobile.feature.voicecapture

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.common.AppRuntimeConfig
import com.fdbase.mobile.core.model.MeetingPromotionOptions
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.network.ActiveServerSessionProvider
import com.fdbase.mobile.core.network.ServerEndpoint
import com.fdbase.mobile.core.voicecapture.AudioInputDevice
import com.fdbase.mobile.core.voicecapture.VoiceCaptureEngine
import com.fdbase.mobile.core.voicecapture.VoiceCaptureEngineProvider
import com.fdbase.mobile.core.voicecapture.VoiceCaptureStartRequest
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.collections.immutable.toImmutableList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

/**
 * Strict-UDF Lifecycle [ViewModel] coordinating pure-native 6-layer voice capture,
 * offline VFS segment flushing, audio input device switching, plugin availability degradation,
 * and explicit `personal-*` promotion confirmation (enforcing `ArchitectureConstitutionTest`).
 */
@HiltViewModel
class VoiceCaptureViewModel internal constructor(
    private val savedStateHandle: SavedStateHandle,
    private val endpoint: ServerEndpoint,
    private val engine: VoiceCaptureEngine,
    private val deviceId: String,
    private val sourceSpaceSlug: String?,
    private val sourceSpaceId: String?,
    private val scope: CoroutineScope?,
    meetingsPluginInstalled: Boolean,
) : ViewModel() {

    @Inject
    constructor(
        savedStateHandle: SavedStateHandle,
        activeServerProvider: ActiveServerSessionProvider,
        engineProvider: VoiceCaptureEngineProvider,
        runtimeConfig: AppRuntimeConfig,
    ) : this(
        savedStateHandle,
        resolveEndpoint(savedStateHandle, activeServerProvider),
        engineProvider.engineFor(
            serverId = resolveEndpoint(savedStateHandle, activeServerProvider).serverId,
            baseUrl = resolveEndpoint(savedStateHandle, activeServerProvider).baseUrl,
        ),
        runtimeConfig.deviceId(),
        savedStateHandle.get<String>(KEY_SOURCE_SPACE_SLUG),
        savedStateHandle.get<String>(KEY_SOURCE_SPACE_ID),
        null,
        true,
    )

    constructor(
        endpoint: ServerEndpoint,
        engine: VoiceCaptureEngine,
        deviceId: String,
        sourceSpaceSlug: String? = null,
        sourceSpaceId: String? = null,
        scope: CoroutineScope? = null,
        meetingsPluginInstalled: Boolean = true,
        savedStateHandle: SavedStateHandle = SavedStateHandle(),
    ) : this(
        savedStateHandle,
        endpoint,
        engine,
        deviceId,
        sourceSpaceSlug,
        sourceSpaceId,
        scope,
        meetingsPluginInstalled,
    )

    private val workScope: CoroutineScope
        get() = scope ?: viewModelScope

    private val _uiState = MutableStateFlow(
        VoiceCaptureUiState(
            isMeetingsPluginInstalled = meetingsPluginInstalled,
            sourceSpaceSlug = sourceSpaceSlug,
        ),
    )
    val uiState: StateFlow<VoiceCaptureUiState> = _uiState.asStateFlow()

    private val snapshotCollectJob: Job

    init {
        snapshotCollectJob = workScope.launch {
            engine.snapshot.collect { snap ->
                _uiState.update { current ->
                    current.copy(
                        captureState = snap.state,
                        sourceSpaceSlug = snap.sourceSpaceSlug ?: current.sourceSpaceSlug,
                        activeMeetingId = snap.meetingId ?: current.activeMeetingId,
                        elapsedMs = snap.elapsedMs,
                        currentSeqNo = snap.currentSeqNo,
                        sealedSegmentCount = snap.sealedSegmentCount,
                        pendingUploadCount = snap.pendingUploadCount,
                        permanentFailedUploadCount = snap.permanentFailedUploadCount,
                        activeRoute = snap.activeRoute,
                        activeDeviceLabel = snap.activeDeviceLabel,
                        availableInputDevices = snap.availableInputDevices.toImmutableList(),
                        routeHistory = snap.routeHistory.toImmutableList(),
                        hardwareEffects = snap.hardwareEffects,
                        interruptionCount = snap.interruptionCount,
                        interruptionReason = snap.interruptionReason,
                        isSpeechActive = snap.isSpeechActive,
                        vadLevel = snap.vadLevel,
                        lastFingerprint = snap.lastFingerprint,
                        captureErrorCode = snap.errorCode,
                    )
                }
            }
        }
    }

    fun setMeetingsPluginInstalled(installed: Boolean) {
        _uiState.update { it.copy(isMeetingsPluginInstalled = installed) }
    }

    fun refreshInputDevices() {
        val devices = engine.refreshAvailableInputDevices()
        _uiState.update { it.copy(availableInputDevices = devices.toImmutableList()) }
    }

    fun selectInputDevice(device: AudioInputDevice) {
        engine.selectInputDevice(device)
    }

    fun startRecording(
        title: String? = null,
        hasMicrophonePermission: Boolean = true,
    ) {
        val remoteEndpoint = if (_uiState.value.isMeetingsPluginInstalled) endpoint else null
        workScope.launch {
            _uiState.update { it.copy(networkError = null, captureErrorCode = null) }
            engine.startCapture(
                VoiceCaptureStartRequest(
                    endpoint = remoteEndpoint,
                    spaceId = sourceSpaceId,
                    spaceSlug = sourceSpaceSlug,
                    deviceId = deviceId,
                    title = title,
                    hasMicrophonePermission = hasMicrophonePermission,
                ),
            )
        }
    }

    fun resumeRecording() {
        engine.resumeFromInterruption()
    }

    fun finalizeRecording(
        title: String? = null,
        consentAck: Boolean = false,
    ) {
        val remoteEndpoint = if (_uiState.value.isMeetingsPluginInstalled) endpoint else null
        workScope.launch {
            val outcome = engine.finalizeCapture(
                endpoint = remoteEndpoint,
                title = title,
                consentAck = consentAck,
            )
            _uiState.update { current ->
                current.copy(
                    activeMeetingId = outcome.serverSession?.meetingId ?: current.activeMeetingId,
                    pendingUploadCount = outcome.uploadReport?.remainingCount ?: engine.uploadQueue.pendingCount(),
                    permanentFailedUploadCount = engine.uploadQueue.permanentFailedCount(),
                    lastFingerprint = outcome.sessionFingerprint,
                )
            }
        }
    }

    fun flushOfflineQueue() {
        if (!_uiState.value.isMeetingsPluginInstalled) return
        workScope.launch {
            _uiState.update { it.copy(isSyncingQueue = true, networkError = null) }
            val report = engine.flushPendingUploads(endpoint = endpoint, forceAll = true)
            _uiState.update {
                it.copy(
                    isSyncingQueue = false,
                    pendingUploadCount = report.remainingCount,
                    permanentFailedUploadCount = engine.uploadQueue.permanentFailedCount(),
                )
            }
        }
    }

    fun retryPermanentFailedUploads() {
        if (!_uiState.value.isMeetingsPluginInstalled) return
        workScope.launch {
            _uiState.update { it.copy(isSyncingQueue = true, networkError = null) }
            val report = engine.retryPermanentFailedUploads(endpoint = endpoint)
            _uiState.update {
                it.copy(
                    isSyncingQueue = false,
                    pendingUploadCount = report.remainingCount,
                    permanentFailedUploadCount = engine.uploadQueue.permanentFailedCount(),
                )
            }
        }
    }

    fun openPromotionSheet(
        meetingId: String,
        targetSpaces: List<SpaceSummary>,
    ) {
        if (!_uiState.value.isMeetingsPluginInstalled) return
        val currentSourceSlug = _uiState.value.sourceSpaceSlug
        val eligibleTargets = targetSpaces.filter { it.slug != currentSourceSlug }
        _uiState.update { current ->
            current.copy(
                networkError = null,
                promotionDraft = PromotionDraftState(
                    visible = true,
                    meetingId = meetingId,
                    sourceSpaceSlug = currentSourceSlug,
                    availableTargetSpaces = eligibleTargets.toImmutableList(),
                    selectedTargetSpaceSlug = eligibleTargets.firstOrNull()?.slug,
                    stripRawAudio = false,
                    redactSpeakers = false,
                    includeVoiceprintMatches = false,
                    note = "",
                    isSubmitting = false,
                    promotedResult = null,
                ),
            )
        }
    }

    fun dismissPromotionSheet() {
        _uiState.update { current ->
            current.copy(promotionDraft = PromotionDraftState())
        }
    }

    fun selectPromotionTarget(spaceSlug: String) {
        _uiState.update { current ->
            current.copy(
                promotionDraft = current.promotionDraft.copy(selectedTargetSpaceSlug = spaceSlug),
            )
        }
    }

    fun toggleStripRawAudio() {
        _uiState.update { current ->
            current.copy(
                promotionDraft = current.promotionDraft.copy(
                    stripRawAudio = !current.promotionDraft.stripRawAudio,
                ),
            )
        }
    }

    fun toggleRedactSpeakers() {
        _uiState.update { current ->
            current.copy(
                promotionDraft = current.promotionDraft.copy(
                    redactSpeakers = !current.promotionDraft.redactSpeakers,
                ),
            )
        }
    }

    fun toggleIncludeVoiceprintMatches() {
        _uiState.update { current ->
            current.copy(
                promotionDraft = current.promotionDraft.copy(
                    includeVoiceprintMatches = !current.promotionDraft.includeVoiceprintMatches,
                ),
            )
        }
    }

    fun updatePromotionNote(note: String) {
        _uiState.update { current ->
            current.copy(
                promotionDraft = current.promotionDraft.copy(note = note),
            )
        }
    }

    /**
     * Explicit confirmation action for `personal-*` -> Team Space promotion.
     */
    fun confirmExplicitPromotion() {
        if (!_uiState.value.isMeetingsPluginInstalled) return
        val draft = _uiState.value.promotionDraft
        val meetingId = draft.meetingId ?: return
        val targetSlug = draft.selectedTargetSpaceSlug ?: return
        if (!draft.canConfirmPromotion) return

        val targetSpaceId = draft.availableTargetSpaces
            .firstOrNull { it.slug == targetSlug }
            ?.id

        workScope.launch {
            _uiState.update { current ->
                current.copy(
                    networkError = null,
                    promotionDraft = current.promotionDraft.copy(isSubmitting = true),
                )
            }
            val result = engine.promoteMeetingExplicitly(
                endpoint = endpoint,
                meetingId = meetingId,
                options = MeetingPromotionOptions(
                    targetSpaceId = targetSpaceId,
                    targetSpaceSlug = targetSlug,
                    stripRawAudio = draft.stripRawAudio,
                    redactSpeakers = draft.redactSpeakers,
                    includeVoiceprintMatches = draft.includeVoiceprintMatches,
                    note = draft.note.trim().takeIf { it.isNotEmpty() },
                ),
                userConfirmed = true,
            )
            when (result) {
                is AppResult.Success -> {
                    _uiState.update { current ->
                        current.copy(
                            promotionDraft = current.promotionDraft.copy(
                                isSubmitting = false,
                                promotedResult = result.value,
                            ),
                        )
                    }
                }

                is AppResult.Failure -> {
                    _uiState.update { current ->
                        current.copy(
                            networkError = result.error,
                            promotionDraft = current.promotionDraft.copy(isSubmitting = false),
                        )
                    }
                }
            }
        }
    }

    fun dismissError() {
        _uiState.update { it.copy(networkError = null, captureErrorCode = null) }
    }

    public override fun onCleared() {
        snapshotCollectJob.cancel()
        super.onCleared()
    }

    fun close() {
        onCleared()
        scope?.cancel()
    }

    companion object {
        private const val KEY_SERVER_ID = "voice_server_id"
        private const val KEY_BASE_URL = "voice_base_url"
        private const val KEY_SOURCE_SPACE_SLUG = "voice_source_space_slug"
        private const val KEY_SOURCE_SPACE_ID = "voice_source_space_id"

        private fun resolveEndpoint(
            savedStateHandle: SavedStateHandle,
            activeServerProvider: ActiveServerSessionProvider,
        ): ServerEndpoint {
            val active = activeServerProvider.activeEndpoint
            if (active != null) {
                savedStateHandle[KEY_SERVER_ID] = active.serverId
                savedStateHandle[KEY_BASE_URL] = active.baseUrl
                return active
            }
            val savedId = savedStateHandle.get<String>(KEY_SERVER_ID).orEmpty()
            val savedUrl = savedStateHandle.get<String>(KEY_BASE_URL).orEmpty()
            return ServerEndpoint(serverId = savedId, baseUrl = savedUrl)
        }
    }
}
