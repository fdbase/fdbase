package com.fdbase.mobile.core.voicecapture

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.sqrt

/**
 * Layer 4 pure-Kotlin 32-bin energy envelope audio fingerprint (`env32:v1`).
 *
 * Strictly bit-for-bit aligned with ADR-0011 Step 2 cross-repo specification
 * (FDBase Go control plane, `ext-webhook-ingest` Go, `fdbase-ios` Swift, `fdbase-android` Kotlin):
 *
 * 1. Input `samples[0..n-1]`: non-finite values (`NaN`, `±Infinity`) are treated as `0.0`.
 *    Finite values are NOT clamped (relative peak normalization is scale-invariant).
 * 2. If `n == 0` or `maxRMS <= 0.0`, return `"env32:v1:"` followed by 32 comma-separated `0`s.
 * 3. For each bucket `i in 0..31`:
 *    - `start = ((i.toLong() * n) / 32L).toInt()`
 *    - `end = (((i + 1).toLong() * n) / 32L).toInt()`
 *    - If `end <= start` (when `0 < n < 32`), `rms[i] = abs(sample(min(start, n - 1)))`.
 *    - Otherwise, `rms[i] = sqrt(sum(s * s) / (end - start).toDouble())` in IEEE 754 `Double`.
 * 4. Peak-normalize and quantize half-away-from-zero:
 *    - `b[i] = floor((rms[i] / maxRMS) * 255.0 + 0.5).toInt().coerceIn(0, 255)`.
 * 5. Output `"env32:v1:" + b.joinToString(",")`.
 */
object AudioFingerprint {
    const val ENV32_V1_PREFIX: String = "env32:v1:"
    const val BIN_COUNT: Int = 32
    const val ALL_ZERO_ENV32_V1: String =
        "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"

    fun computeEnv32V1(samples: FloatArray): String {
        val n = samples.size
        if (n == 0) return ALL_ZERO_ENV32_V1

        val rms = DoubleArray(BIN_COUNT)
        var maxRms = 0.0

        for (i in 0 until BIN_COUNT) {
            val start = ((i.toLong() * n.toLong()) / BIN_COUNT.toLong()).toInt()
            val end = (((i + 1).toLong() * n.toLong()) / BIN_COUNT.toLong()).toInt()
            val value = if (end <= start) {
                val idx = minOf(start, n - 1)
                abs(sanitizeSample(samples[idx]))
            } else {
                var sumSq = 0.0
                for (j in start until end) {
                    val s = sanitizeSample(samples[j])
                    sumSq += s * s
                }
                sqrt(sumSq / (end - start).toDouble())
            }
            rms[i] = value
            if (value > maxRms) {
                maxRms = value
            }
        }

        if (!maxRms.isFinite() || maxRms <= 0.0) {
            return ALL_ZERO_ENV32_V1
        }

        val sb = StringBuilder(ENV32_V1_PREFIX.length + BIN_COUNT * 4)
        sb.append(ENV32_V1_PREFIX)
        for (i in 0 until BIN_COUNT) {
            if (i > 0) sb.append(',')
            val scaled = (rms[i] / maxRms) * 255.0
            val bin = floor(scaled + 0.5).toInt().coerceIn(0, 255)
            sb.append(bin)
        }
        return sb.toString()
    }

    /**
     * Converts little-endian signed 16-bit PCM bytes into normalized mono float samples
     * (`int16 / 32768.0`, averaging multi-channel frames to mono) and computes `env32:v1`.
     */
    fun computeEnv32V1FromPcm16Le(pcmBytes: ByteArray, channels: Int = 1): String {
        val safeChannels = maxOf(1, channels)
        val bytesPerFrame = safeChannels * 2
        val frameCount = pcmBytes.size / bytesPerFrame
        if (frameCount <= 0) return ALL_ZERO_ENV32_V1

        val monoSamples = FloatArray(frameCount)
        var offset = 0
        for (f in 0 until frameCount) {
            var sum = 0.0
            for (c in 0 until safeChannels) {
                val lo = pcmBytes[offset].toInt() and 0xFF
                val hi = pcmBytes[offset + 1].toInt()
                val pcm16 = (hi shl 8) or lo
                sum += pcm16.toDouble() / 32768.0
                offset += 2
            }
            monoSamples[f] = (sum / safeChannels.toDouble()).toFloat()
        }
        return computeEnv32V1(monoSamples)
    }

    /**
     * Parses and validates a canonical `env32:v1:<32 ints 0..255>` fingerprint string.
     */
    fun parseEnv32V1(fingerprint: String): IntArray? {
        if (!fingerprint.startsWith(ENV32_V1_PREFIX)) return null
        val payload = fingerprint.removePrefix(ENV32_V1_PREFIX)
        val parts = payload.split(',')
        if (parts.size != BIN_COUNT) return null
        val bins = IntArray(BIN_COUNT)
        for (i in 0 until BIN_COUNT) {
            val value = parts[i].toIntOrNull() ?: return null
            if (value !in 0..255) return null
            bins[i] = value
        }
        return bins
    }

    /**
     * Computes cosine similarity in `[0.0, 1.0]` between two valid `env32:v1` fingerprints.
     * Returns `0.0` if either fingerprint is invalid or all-zero.
     */
    fun cosineSimilarity(a: String, b: String): Double {
        val va = parseEnv32V1(a) ?: return 0.0
        val vb = parseEnv32V1(b) ?: return 0.0
        var dot = 0.0
        var normA = 0.0
        var normB = 0.0
        for (i in 0 until BIN_COUNT) {
            val da = va[i].toDouble()
            val db = vb[i].toDouble()
            dot += da * db
            normA += da * da
            normB += db * db
        }
        if (normA <= 0.0 || normB <= 0.0) return 0.0
        return (dot / (sqrt(normA) * sqrt(normB))).coerceIn(0.0, 1.0)
    }

    private fun sanitizeSample(sample: Float): Double {
        val d = sample.toDouble()
        return if (d.isFinite()) d else 0.0
    }
}
