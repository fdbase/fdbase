package com.fdbase.mobile.feature.onboarding

import com.fdbase.mobile.core.model.FdbDeepLinkParser
import com.fdbase.mobile.core.model.FdbRoute
import com.fdbase.mobile.core.security.PairCodeUriValidator
import com.fdbase.mobile.core.security.PairUriRejectionReason
import com.fdbase.mobile.core.security.PairUriValidationResult
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.nio.ByteBuffer

/**
 * Pluggable luminance-frame QR decoder interface so CameraX analysis can be
 * verified deterministically in JVM unit tests without hardware cameras.
 */
interface QrCodeFrameDecoder {
    fun decodeLuminance(luminance: ByteArray, width: Int, height: Int): String?
}

/**
 * Pure open-source ZXing QR decoder (zero Google Play Services / zero MLKit).
 */
class ZxingQrCodeFrameDecoder : QrCodeFrameDecoder {
    private val hints: Map<DecodeHintType, Any> = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to true,
    )

    private val readerLock = Any()
    private val reader = MultiFormatReader().apply { setHints(hints) }

    override fun decodeLuminance(luminance: ByteArray, width: Int, height: Int): String? {
        if (width <= 0 || height <= 0 || luminance.size < width * height) {
            return null
        }
        return synchronized(readerLock) {
            try {
                val source = PlanarYUVLuminanceSource(
                    luminance,
                    width,
                    height,
                    0,
                    0,
                    width,
                    height,
                    false,
                )
                val bitmap = BinaryBitmap(HybridBinarizer(source))
                reader.decodeWithState(bitmap)?.text?.trim()?.takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            } finally {
                reader.reset()
            }
        }
    }
}

sealed interface PairQrScanOutcome {
    data class ValidPair(val origin: String, val code: String) : PairQrScanOutcome
    data class InvalidPairLink(val message: String) : PairQrScanOutcome
}

object PairQrPayloadValidator {
    fun parseAndValidate(
        rawText: String,
        allowDebugLoopbackHttp: Boolean = false,
    ): PairQrScanOutcome {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) {
            return PairQrScanOutcome.InvalidPairLink("未识别到有效的配对二维码，请重新对准。")
        }

        val parsedRoute = FdbDeepLinkParser.parse(trimmed)
        if (parsedRoute !is FdbRoute.PairConfirm) {
            return PairQrScanOutcome.InvalidPairLink("该二维码不是 FDBase 配对码，请扫描电脑端工作区生成的配对二维码。")
        }

        return when (val validation = PairCodeUriValidator.validate(trimmed, allowDebugLoopbackHttp)) {
            is PairUriValidationResult.Valid -> PairQrScanOutcome.ValidPair(
                origin = validation.parsed.origin,
                code = validation.parsed.code,
            )

            is PairUriValidationResult.Invalid -> PairQrScanOutcome.InvalidPairLink(
                message = rejectionMessage(validation.reason),
            )
        }
    }

    private fun rejectionMessage(reason: PairUriRejectionReason): String = when (reason) {
        PairUriRejectionReason.INSECURE_ORIGIN_SCHEME ->
            "配对二维码中的工作区地址未启用加密连接，已拒绝接入。"
        PairUriRejectionReason.USERINFO_NOT_ALLOWED ->
            "配对二维码包含不受支持的地址前缀，已拒绝接入。"
        PairUriRejectionReason.MISSING_CODE,
        PairUriRejectionReason.INVALID_CODE_FORMAT,
        -> "配对码格式无效或已损坏，请在电脑端重新生成二维码。"
        else -> "无法识别该配对二维码，请在电脑端重新生成后重试。"
    }
}

/**
 * Extracts a tightly packed Y-plane luminance byte array (`width * height`) from a
 * CameraX `ImageProxy` Y-plane buffer, respecting arbitrary `rowStride` and `pixelStride`.
 */
internal fun extractYPlaneLuminance(
    buffer: ByteBuffer,
    width: Int,
    height: Int,
    rowStride: Int,
    pixelStride: Int,
): ByteArray {
    val output = ByteArray(width * height)
    val dup = buffer.duplicate()
    dup.rewind()

    if (pixelStride == 1 && rowStride == width) {
        dup.get(output, 0, minOf(output.size, dup.remaining()))
        return output
    }

    val rowBytes = ByteArray(rowStride)
    for (row in 0 until height) {
        val remaining = dup.remaining()
        if (remaining <= 0) break
        val toRead = minOf(rowStride, remaining)
        dup.get(rowBytes, 0, toRead)
        val rowOffset = row * width
        if (pixelStride == 1) {
            val copyLen = minOf(width, toRead)
            System.arraycopy(rowBytes, 0, output, rowOffset, copyLen)
        } else {
            for (col in 0 until width) {
                val srcIndex = col * pixelStride
                if (srcIndex < toRead) {
                    output[rowOffset + col] = rowBytes[srcIndex]
                }
            }
        }
    }
    return output
}
