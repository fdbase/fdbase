package com.fdbase.mobile.core.voicecapture

import kotlin.math.log10
import kotlin.math.sqrt

data class VadConfig(
    val speechRmsThreshold: Double = 0.015,
    val hangoverFrames: Int = 6,
    val silenceFloorDbfs: Double = -60.0,
)

data class VadFrameDecision(
    val isSpeech: Boolean,
    val rawAboveThreshold: Boolean,
    val rms: Double,
    val dbfs: Double,
    val normalizedLevel: Float,
)

/**
 * Layer 4 pure-Kotlin lightweight RMS Voice Activity Detector (zero ML / zero ORT).
 *
 * Uses RMS energy threshold + configurable hangover frames to avoid chopping quiet syllables
 * while providing a smooth normalized meter (`0f..1f`) for Tone UI rendering.
 */
class EnergyVad(
    private val config: VadConfig = VadConfig(),
) {
    private var remainingHangover: Int = 0
    private var totalFrames: Long = 0L
    private var speechFrames: Long = 0L

    fun analyzeFrame(samples: FloatArray): VadFrameDecision {
        if (samples.isEmpty()) {
            return VadFrameDecision(
                isSpeech = false,
                rawAboveThreshold = false,
                rms = 0.0,
                dbfs = config.silenceFloorDbfs,
                normalizedLevel = 0f,
            )
        }
        var sumSq = 0.0
        for (s in samples) {
            val d = s.toDouble()
            if (d.isFinite()) {
                sumSq += d * d
            }
        }
        val rms = sqrt(sumSq / samples.size.toDouble())
        val rawSpeech = rms >= config.speechRmsThreshold
        val isSpeech = if (rawSpeech) {
            remainingHangover = config.hangoverFrames
            true
        } else if (remainingHangover > 0) {
            remainingHangover--
            true
        } else {
            false
        }

        totalFrames++
        if (isSpeech) speechFrames++

        val dbfs = if (rms <= 1e-9) {
            config.silenceFloorDbfs
        } else {
            maxOf(config.silenceFloorDbfs, 20.0 * log10(rms))
        }
        val floor = config.silenceFloorDbfs
        val normalized = if (floor < 0.0) {
            ((dbfs - floor) / (-floor)).toFloat().coerceIn(0f, 1f)
        } else {
            0f
        }

        return VadFrameDecision(
            isSpeech = isSpeech,
            rawAboveThreshold = rawSpeech,
            rms = rms,
            dbfs = dbfs,
            normalizedLevel = normalized,
        )
    }

    fun analyzePcm16Le(pcmBytes: ByteArray): VadFrameDecision {
        val count = pcmBytes.size / 2
        if (count <= 0) return analyzeFrame(FloatArray(0))
        val floats = FloatArray(count)
        for (i in 0 until count) {
            val lo = pcmBytes[i * 2].toInt() and 0xFF
            val hi = pcmBytes[i * 2 + 1].toInt()
            val pcm16 = (hi shl 8) or lo
            floats[i] = (pcm16.toDouble() / 32768.0).toFloat()
        }
        return analyzeFrame(floats)
    }

    fun speechRatio(): Double = if (totalFrames == 0L) 0.0 else speechFrames.toDouble() / totalFrames.toDouble()

    fun reset() {
        remainingHangover = 0
        totalFrames = 0L
        speechFrames = 0L
    }
}
