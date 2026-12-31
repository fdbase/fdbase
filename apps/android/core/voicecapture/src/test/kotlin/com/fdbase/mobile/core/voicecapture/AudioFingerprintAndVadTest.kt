package com.fdbase.mobile.core.voicecapture

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class AudioFingerprintAndVadTest {

    @Test
    fun `env32 v1 passes all 5 canonical cross-repo golden vectors (Go, Swift, Kotlin parity)`() {
        // Vector 1: empty input -> 32 zeros
        assertEquals(
            AudioFingerprint.ALL_ZERO_ENV32_V1,
            AudioFingerprint.computeEnv32V1(FloatArray(0)),
        )

        // Vector 2: 32 x 0.0 -> 32 zeros
        assertEquals(
            AudioFingerprint.ALL_ZERO_ENV32_V1,
            AudioFingerprint.computeEnv32V1(FloatArray(32) { 0.0f }),
        )

        // Vector 3: 32 x 0.5 -> 32 x 255
        val expectedAll255 = "env32:v1:" + List(32) { 255 }.joinToString(",")
        assertEquals(
            expectedAll255,
            AudioFingerprint.computeEnv32V1(FloatArray(32) { 0.5f }),
        )

        // Vector 4: 64 samples, first 32 = 0.5, last 32 = 0.25 -> first 16 = 255, last 16 = 128
        val stepSamples = FloatArray(64) { idx -> if (idx < 32) 0.5f else 0.25f }
        val expectedStep = "env32:v1:" + (List(16) { 255 } + List(16) { 128 }).joinToString(",")
        assertEquals(expectedStep, AudioFingerprint.computeEnv32V1(stepSamples))

        // Vector 5: 64 samples, bucket i has 2 samples = float32(i) / 31.0
        val rampSamples = FloatArray(64) { idx -> (idx / 2).toFloat() / 31.0f }
        val expectedRamp =
            "env32:v1:0,8,16,25,33,41,49,58,66,74,82,90,99,107,115,123,132,140,148,156,165,173,181,189,197,206,214,222,230,239,247,255"
        assertEquals(expectedRamp, AudioFingerprint.computeEnv32V1(rampSamples))
    }

    @Test
    fun `env32 v1 handles short inputs (n less than 32), non-finite floats, scale invariance, and PCM16 LE downmix`() {
        // n = 1 non-zero sample -> every bucket samples index 0 -> all 255
        val expectedAll255 = "env32:v1:" + List(32) { 255 }.joinToString(",")
        assertEquals(expectedAll255, AudioFingerprint.computeEnv32V1(floatArrayOf(0.4f)))

        // Non-finite samples (NaN / +Inf / -Inf) treated as 0.0
        assertEquals(
            AudioFingerprint.ALL_ZERO_ENV32_V1,
            AudioFingerprint.computeEnv32V1(floatArrayOf(Float.NaN, Float.POSITIVE_INFINITY, Float.NEGATIVE_INFINITY)),
        )

        // Scale invariance (finite values > 1.0 are NOT clamped, preserving relative peak envelope)
        val unscaled = FloatArray(64) { idx -> if (idx < 32) 0.5f else 0.25f }
        val scaledUp = FloatArray(64) { idx -> if (idx < 32) 2.0f else 1.0f }
        assertEquals(
            AudioFingerprint.computeEnv32V1(unscaled),
            AudioFingerprint.computeEnv32V1(scaledUp),
        )

        // PCM16 LE mono & stereo frame averaging
        val monoBuf = ByteBuffer.allocate(64 * 2).order(ByteOrder.LITTLE_ENDIAN)
        val stereoBuf = ByteBuffer.allocate(64 * 4).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until 64) {
            val s: Short = if (i < 32) 16384 else 8192 // 0.5 and 0.25
            monoBuf.putShort(s)
            stereoBuf.putShort(s)
            stereoBuf.putShort(s)
        }
        val expectedStep = "env32:v1:" + (List(16) { 255 } + List(16) { 128 }).joinToString(",")
        assertEquals(expectedStep, AudioFingerprint.computeEnv32V1FromPcm16Le(monoBuf.array(), channels = 1))
        assertEquals(expectedStep, AudioFingerprint.computeEnv32V1FromPcm16Le(stereoBuf.array(), channels = 2))
    }

    @Test
    fun `parseEnv32V1 and cosineSimilarity validate format and compute accurate similarity`() {
        val fpA = AudioFingerprint.computeEnv32V1(FloatArray(64) { idx -> if (idx < 32) 0.8f else 0.0f })
        val fpB = AudioFingerprint.computeEnv32V1(FloatArray(64) { idx -> if (idx < 32) 0.0f else 0.8f })

        assertNotNull(AudioFingerprint.parseEnv32V1(fpA))
        assertNull(AudioFingerprint.parseEnv32V1("invalid:v1:0,1"))
        assertNull(AudioFingerprint.parseEnv32V1("env32:v1:" + List(32) { 256 }.joinToString(",")))

        assertEquals(1.0, AudioFingerprint.cosineSimilarity(fpA, fpA), 1e-6)
        assertEquals(0.0, AudioFingerprint.cosineSimilarity(fpA, fpB), 1e-6)
        assertEquals(0.0, AudioFingerprint.cosineSimilarity(AudioFingerprint.ALL_ZERO_ENV32_V1, fpA), 1e-6)
    }

    @Test
    fun `EnergyVad distinguishes speech from silence and honors hangover frames`() {
        val vad = EnergyVad(VadConfig(speechRmsThreshold = 0.02, hangoverFrames = 2))

        val silentFrame = FloatArray(320) { 0.001f }
        val speechFrame = FloatArray(320) { 0.15f }

        val d0 = vad.analyzeFrame(silentFrame)
        assertFalse(d0.isSpeech)
        assertFalse(d0.rawAboveThreshold)

        val d1 = vad.analyzeFrame(speechFrame)
        assertTrue(d1.isSpeech)
        assertTrue(d1.rawAboveThreshold)
        assertTrue(d1.normalizedLevel > 0.5f)

        // Hangover frame 1 and 2 stay active even when amplitude drops
        assertTrue(vad.analyzeFrame(silentFrame).isSpeech)
        assertTrue(vad.analyzeFrame(silentFrame).isSpeech)
        // Frame 3 after hangover returns to silence
        assertFalse(vad.analyzeFrame(silentFrame).isSpeech)

        assertTrue(vad.speechRatio() in 0.5..0.7)
    }
}
