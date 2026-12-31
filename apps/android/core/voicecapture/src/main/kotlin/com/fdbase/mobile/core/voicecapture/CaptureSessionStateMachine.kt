package com.fdbase.mobile.core.voicecapture

import com.fdbase.mobile.core.model.AudioRouteChangeEvent
import com.fdbase.mobile.core.model.AudioRouteKind
import com.fdbase.mobile.core.model.CaptureInterruptionReason
import com.fdbase.mobile.core.model.CaptureSessionState
import com.fdbase.mobile.core.model.HardwareEffectsStatus
import com.fdbase.mobile.core.model.VoiceCaptureErrorCode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Immutable snapshot of the Layer 1 voice capture session state machine.
 */
data class CaptureSessionSnapshot(
    val state: CaptureSessionState = CaptureSessionState.IDLE,
    val localSessionId: String? = null,
    val remoteSessionId: String? = null,
    val meetingId: String? = null,
    val sourceSpaceSlug: String? = null,
    val startedAtMs: Long? = null,
    val elapsedMs: Long = 0L,
    val currentSeqNo: Int = 0,
    val sealedSegmentCount: Int = 0,
    val pendingUploadCount: Int = 0,
    val permanentFailedUploadCount: Int = 0,
    val activeRoute: AudioRouteKind = AudioRouteKind.BUILTIN_MIC,
    val activeDeviceLabel: String = AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE.label,
    val availableInputDevices: List<AudioInputDevice> = listOf(AndroidAudioRouteMonitor.DEFAULT_BUILTIN_DEVICE),
    val routeHistory: List<AudioRouteChangeEvent> = emptyList(),
    val hardwareEffects: HardwareEffectsStatus = HardwareEffectsStatus(),
    val interruptionCount: Int = 0,
    val interruptionReason: CaptureInterruptionReason? = null,
    val isSpeechActive: Boolean = false,
    val vadLevel: Float = 0f,
    val errorCode: VoiceCaptureErrorCode? = null,
    val lastFingerprint: String? = null,
)

data class CaptureTransitionRecord(
    val from: CaptureSessionState,
    val to: CaptureSessionState,
    val timestampMs: Long,
    val reason: String,
)

/**
 * Layer 1 pure-Kotlin deterministic state machine for anti-interference voice capture.
 *
 * Enforces legal lifecycle transitions across:
 * `IDLE`, `RECORDING`, `INTERRUPTED`, `RECONNECTING`, `FINALIZING`, `ERROR`.
 */
class CaptureSessionStateMachine(
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val _snapshot = MutableStateFlow(CaptureSessionSnapshot())
    val snapshot: StateFlow<CaptureSessionSnapshot> = _snapshot.asStateFlow()

    private val _transitions = mutableListOf<CaptureTransitionRecord>()
    val transitions: List<CaptureTransitionRecord>
        get() = synchronized(lock) { _transitions.toList() }

    val currentState: CaptureSessionState
        get() = _snapshot.value.state

    fun transition(
        target: CaptureSessionState,
        reason: String,
        transform: (CaptureSessionSnapshot) -> CaptureSessionSnapshot = { it },
    ): Boolean = synchronized(lock) {
        val current = _snapshot.value
        if (!isLegalTransition(current.state, target)) {
            return false
        }
        val next = transform(current).copy(state = target)
        _snapshot.value = next
        _transitions.add(
            CaptureTransitionRecord(
                from = current.state,
                to = target,
                timestampMs = clockMs(),
                reason = reason,
            ),
        )
        true
    }

    fun updateSnapshot(transform: (CaptureSessionSnapshot) -> CaptureSessionSnapshot) {
        synchronized(lock) {
            val current = _snapshot.value
            // Preserve current state so updateSnapshot can never bypass transition validation.
            _snapshot.value = transform(current).copy(state = current.state)
        }
    }

    fun resetToIdle(): Boolean = synchronized(lock) {
        val current = _snapshot.value
        if (current.state == CaptureSessionState.IDLE) {
            _snapshot.value = CaptureSessionSnapshot()
            return true
        }
        if (!isLegalTransition(current.state, CaptureSessionState.IDLE)) {
            return false
        }
        _snapshot.value = CaptureSessionSnapshot()
        _transitions.add(
            CaptureTransitionRecord(
                from = current.state,
                to = CaptureSessionState.IDLE,
                timestampMs = clockMs(),
                reason = "reset_to_idle",
            ),
        )
        true
    }

    /**
     * Unconditionally resets the state machine back to `IDLE` during emergency abort
     * (e.g., user logout, session revocation, or server switch) so no late PCM frames
     * can be accepted after capture teardown.
     */
    fun forceResetToIdle(reason: String = "aborted") = synchronized(lock) {
        val current = _snapshot.value
        _snapshot.value = CaptureSessionSnapshot()
        if (current.state != CaptureSessionState.IDLE) {
            _transitions.add(
                CaptureTransitionRecord(
                    from = current.state,
                    to = CaptureSessionState.IDLE,
                    timestampMs = clockMs(),
                    reason = reason,
                ),
            )
        }
    }

    companion object {
        fun isLegalTransition(from: CaptureSessionState, to: CaptureSessionState): Boolean =
            when (from) {
                CaptureSessionState.IDLE -> to in setOf(
                    CaptureSessionState.RECORDING,
                    CaptureSessionState.ERROR,
                )
                CaptureSessionState.RECORDING -> to in setOf(
                    CaptureSessionState.INTERRUPTED,
                    CaptureSessionState.RECONNECTING,
                    CaptureSessionState.FINALIZING,
                    CaptureSessionState.ERROR,
                )
                CaptureSessionState.INTERRUPTED -> to in setOf(
                    CaptureSessionState.RECONNECTING,
                    CaptureSessionState.FINALIZING,
                    CaptureSessionState.ERROR,
                )
                CaptureSessionState.RECONNECTING -> to in setOf(
                    CaptureSessionState.RECORDING,
                    CaptureSessionState.INTERRUPTED,
                    CaptureSessionState.FINALIZING,
                    CaptureSessionState.ERROR,
                )
                CaptureSessionState.FINALIZING -> to in setOf(
                    CaptureSessionState.IDLE,
                    CaptureSessionState.ERROR,
                )
                CaptureSessionState.ERROR -> to in setOf(
                    CaptureSessionState.IDLE,
                    CaptureSessionState.RECORDING,
                    CaptureSessionState.ERROR,
                )
            }
    }
}
