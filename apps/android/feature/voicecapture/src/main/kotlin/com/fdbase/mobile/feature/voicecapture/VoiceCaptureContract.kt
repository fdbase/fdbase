package com.fdbase.mobile.feature.voicecapture

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.AudioRouteChangeEvent
import com.fdbase.mobile.core.model.AudioRouteKind
import com.fdbase.mobile.core.model.CaptureInterruptionReason
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.HardwareEffectsStatus
import com.fdbase.mobile.core.model.PromotedMeetingInfo
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.VoiceCaptureErrorCode
import com.fdbase.mobile.core.voicecapture.AndroidAudioRouteMonitor
import com.fdbase.mobile.core.voicecapture.AudioInputDevice
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.persistentListOf

@Immutable
data class PromotionDraftState(
    val visible: Boolean = false,
    val meetingId: String? = null,
    val sourceSpaceSlug: String? = null,
    val availableTargetSpaces: ImmutableList<SpaceSummary> = persistentListOf(),
    val selectedTargetSpaceSlug: String? = null,
    val stripRawAudio: Boolean = false,
    val redactSpeakers: Boolean = false,
    val includeVoiceprintMatches: Boolean = false,
    val note: String = "",
    val isSubmitting: Boolean = false,
    val promotedResult: PromotedMeetingInfo? = null,
) {
    val canConfirmPromotion: Boolean
        get() = visible &&
            !isSubmitting &&
            !meetingId.isNullOrBlank() &&
            !selectedTargetSpaceSlug.isNullOrBlank() &&
            selectedTargetSpaceSlug != sourceSpaceSlug
}

@Immutable
data class VoiceCaptureUiState(
    val captureState: CaptureSessionState = CaptureSessionState.IDLE,
    val isMeetingsPluginInstalled: Boolean = true,
    val sourceSpaceSlug: String? = null,
    val activeMeetingId: String? = null,
    val elapsedMs: Long = 0L,
    val currentSeqNo: Int = 0,
    val sealedSegmentCount: Int = 0,
    val pendingUploadCount: Int = 0,
    val permanentFailedUploadCount: Int = 0,
    val isSyncingQueue: Boolean = false,
    val activeRoute: AudioRouteKind = AudioRouteKind.BUILTIN_MIC,
    val activeDeviceLabel: String = AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE.label,
    val availableInputDevices: ImmutableList<AudioInputDevice> = persistentListOf(
        AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE,
    ),
    val routeHistory: ImmutableList<AudioRouteChangeEvent> = persistentListOf(),
    val hardwareEffects: HardwareEffectsStatus = HardwareEffectsStatus(),
    val interruptionCount: Int = 0,
    val interruptionReason: CaptureInterruptionReason? = null,
    val isSpeechActive: Boolean = false,
    val vadLevel: Float = 0f,
    val lastFingerprint: String? = null,
    val captureErrorCode: VoiceCaptureErrorCode? = null,
    val networkError: HumanError? = null,
    val promotionDraft: PromotionDraftState = PromotionDraftState(),
) {
    val canOpenPersonalPromotion: Boolean
        get() = isMeetingsPluginInstalled &&
            captureState == CaptureSessionState.IDLE &&
            !activeMeetingId.isNullOrBlank() &&
            sourceSpaceSlug?.startsWith("personal-") == true
}
