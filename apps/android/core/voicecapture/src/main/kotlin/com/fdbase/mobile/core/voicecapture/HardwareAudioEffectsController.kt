package com.fdbase.mobile.core.voicecapture

import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import com.fdbase.mobile.core.common.FdbLogger
import com.fdbase.mobile.core.model.HardwareEffectsStatus

/**
 * Layer 4 hardware audio preprocessing controller (AEC / NS / AGC).
 */
interface HardwareAudioEffectsController {
    fun attach(audioSessionId: Int): HardwareEffectsStatus
    fun release()
}

/**
 * Safely probes and attaches Android built-in DSP effects (`AcousticEchoCanceler`,
 * `NoiseSuppressor`, `AutomaticGainControl`) without pulling in any ONNX / heavy ML runtime.
 *
 * All lifecycle methods are `@Synchronized` to prevent concurrent attach/release races
 * across audio route hot-swaps, interruption recovery, and teardown.
 */
class AndroidHardwareAudioEffectsController : HardwareAudioEffectsController {
    private var aec: AcousticEchoCanceler? = null
    private var ns: NoiseSuppressor? = null
    private var agc: AutomaticGainControl? = null

    @Synchronized
    override fun attach(audioSessionId: Int): HardwareEffectsStatus {
        release()
        if (audioSessionId <= 0) {
            return HardwareEffectsStatus()
        }

        val aecAvailable = runCatching { AcousticEchoCanceler.isAvailable() }.getOrDefault(false)
        val aecEnabled = if (aecAvailable) {
            runCatching {
                AcousticEchoCanceler.create(audioSessionId)?.let { effect ->
                    effect.enabled = true
                    aec = effect
                    effect.enabled
                } ?: false
            }.getOrElse { ex ->
                FdbLogger.w(TAG, "Failed to attach hardware AEC", ex)
                false
            }
        } else {
            false
        }

        val nsAvailable = runCatching { NoiseSuppressor.isAvailable() }.getOrDefault(false)
        val nsEnabled = if (nsAvailable) {
            runCatching {
                NoiseSuppressor.create(audioSessionId)?.let { effect ->
                    effect.enabled = true
                    ns = effect
                    effect.enabled
                } ?: false
            }.getOrElse { ex ->
                FdbLogger.w(TAG, "Failed to attach hardware NS", ex)
                false
            }
        } else {
            false
        }

        val agcAvailable = runCatching { AutomaticGainControl.isAvailable() }.getOrDefault(false)
        val agcEnabled = if (agcAvailable) {
            runCatching {
                AutomaticGainControl.create(audioSessionId)?.let { effect ->
                    effect.enabled = true
                    agc = effect
                    effect.enabled
                } ?: false
            }.getOrElse { ex ->
                FdbLogger.w(TAG, "Failed to attach hardware AGC", ex)
                false
            }
        } else {
            false
        }

        return HardwareEffectsStatus(
            aecAvailable = aecAvailable,
            aecEnabled = aecEnabled,
            nsAvailable = nsAvailable,
            nsEnabled = nsEnabled,
            agcAvailable = agcAvailable,
            agcEnabled = agcEnabled,
        )
    }

    @Synchronized
    override fun release() {
        runCatching { aec?.release() }
        runCatching { ns?.release() }
        runCatching { agc?.release() }
        aec = null
        ns = null
        agc = null
    }

    companion object {
        private const val TAG = "HwAudioEffects"
    }
}
