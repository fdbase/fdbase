package com.fdbase.mobile.core.security

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

enum class PairUriRejectionReason {
    MALFORMED_URI,
    UNSUPPORTED_SCHEME,
    UNSUPPORTED_HOST,
    MISSING_ORIGIN,
    MISSING_CODE,
    INVALID_CODE_FORMAT,
    INSECURE_ORIGIN_SCHEME,
    USERINFO_NOT_ALLOWED,
    ORIGIN_HAS_PATH_OR_QUERY,
    INVALID_ORIGIN_HOST,
    INVALID_ORIGIN_PORT,
}

sealed interface OriginValidationResult {
    data class Valid(val normalizedOrigin: String) : OriginValidationResult
    data class Invalid(val reason: PairUriRejectionReason) : OriginValidationResult
}

data class ParsedPairUri(
    val origin: String,
    val code: String,
) {
    override fun toString(): String = "ParsedPairUri(origin=$origin, code=[REDACTED])"
}

sealed interface PairUriValidationResult {
    data class Valid(val parsed: ParsedPairUri) : PairUriValidationResult
    data class Invalid(val reason: PairUriRejectionReason) : PairUriValidationResult
}

/**
 * Validates `fdb://pair?origin=...&code=...` deep links and server origins against
 * scheme injection (`javascript:`, `data:`), userinfo spoofing (`https://evil@good`),
 * and cleartext HTTP (permitted only for explicit debug loopback hosts).
 */
object PairCodeUriValidator {
    private val LOOPBACK_HOSTS = setOf("127.0.0.1", "10.0.2.2", "localhost", "::1", "[::1]")
    private val SAFE_CODE_REGEX = Regex("""^[A-Za-z0-9._~-]{6,256}$""")
    private val FORBIDDEN_SCHEME_PREFIXES = listOf("javascript:", "data:", "file:", "vbscript:", "intent:")

    fun validate(
        rawUri: String,
        allowDebugLoopbackHttp: Boolean = false,
    ): PairUriValidationResult {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty() || trimmed.any { it.isISOControl() }) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.MALFORMED_URI)
        }
        val lower = trimmed.lowercase()
        if (FORBIDDEN_SCHEME_PREFIXES.any { lower.startsWith(it) }) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.UNSUPPORTED_SCHEME)
        }

        val uri = runCatching { URI(trimmed) }.getOrNull()
            ?: return PairUriValidationResult.Invalid(PairUriRejectionReason.MALFORMED_URI)

        if (!uri.scheme.equals("fdb", ignoreCase = true)) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.UNSUPPORTED_SCHEME)
        }
        if (!uri.host.equals("pair", ignoreCase = true)) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.UNSUPPORTED_HOST)
        }
        if (!uri.rawUserInfo.isNullOrEmpty()) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.USERINFO_NOT_ALLOWED)
        }

        val params = parseQuery(uri.rawQuery)
        val rawOrigin = params["origin"]?.trim()
        if (rawOrigin.isNullOrEmpty()) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.MISSING_ORIGIN)
        }
        val rawCode = params["code"]?.trim()
        if (rawCode.isNullOrEmpty()) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.MISSING_CODE)
        }
        if (!SAFE_CODE_REGEX.matches(rawCode)) {
            return PairUriValidationResult.Invalid(PairUriRejectionReason.INVALID_CODE_FORMAT)
        }

        return when (val originCheck = validateOrigin(rawOrigin, allowDebugLoopbackHttp)) {
            is OriginValidationResult.Valid -> PairUriValidationResult.Valid(
                ParsedPairUri(origin = originCheck.normalizedOrigin, code = rawCode),
            )
            is OriginValidationResult.Invalid -> PairUriValidationResult.Invalid(originCheck.reason)
        }
    }

    fun validateOrigin(
        rawOrigin: String,
        allowDebugLoopbackHttp: Boolean = false,
    ): OriginValidationResult {
        val trimmed = rawOrigin.trim()
        if (trimmed.isEmpty() || trimmed.any { it.isISOControl() || it.isWhitespace() }) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.MALFORMED_URI)
        }
        val lower = trimmed.lowercase()
        if (FORBIDDEN_SCHEME_PREFIXES.any { lower.startsWith(it) }) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME)
        }
        if (trimmed.contains("@")) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.USERINFO_NOT_ALLOWED)
        }

        val uri = runCatching { URI(trimmed) }.getOrNull()
            ?: return OriginValidationResult.Invalid(PairUriRejectionReason.MALFORMED_URI)

        if (!uri.rawUserInfo.isNullOrEmpty()) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.USERINFO_NOT_ALLOWED)
        }
        if (!uri.rawQuery.isNullOrEmpty() || !uri.rawFragment.isNullOrEmpty()) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.ORIGIN_HAS_PATH_OR_QUERY)
        }
        val path = uri.rawPath.orEmpty()
        if (path.isNotEmpty() && path != "/") {
            return OriginValidationResult.Invalid(PairUriRejectionReason.ORIGIN_HAS_PATH_OR_QUERY)
        }
        if (path.contains("..")) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.ORIGIN_HAS_PATH_OR_QUERY)
        }

        val scheme = uri.scheme?.lowercase()
            ?: return OriginValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME)
        val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() }
            ?: return OriginValidationResult.Invalid(PairUriRejectionReason.INVALID_ORIGIN_HOST)

        when (scheme) {
            "https" -> Unit
            "http" -> {
                if (!allowDebugLoopbackHttp || host !in LOOPBACK_HOSTS) {
                    return OriginValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME)
                }
            }
            else -> return OriginValidationResult.Invalid(PairUriRejectionReason.INSECURE_ORIGIN_SCHEME)
        }

        val port = uri.port
        if (port != -1 && port !in 1..65535) {
            return OriginValidationResult.Invalid(PairUriRejectionReason.INVALID_ORIGIN_PORT)
        }

        val isDefaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
        val normalized = if (port == -1 || isDefaultPort) {
            "$scheme://$host"
        } else {
            "$scheme://$host:$port"
        }
        return OriginValidationResult.Valid(normalized)
    }

    private fun parseQuery(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val map = linkedMapOf<String, String>()
        for (segment in rawQuery.split('&')) {
            if (segment.isEmpty()) continue
            val eqIdx = segment.indexOf('=')
            val rawKey = if (eqIdx >= 0) segment.substring(0, eqIdx) else segment
            val rawValue = if (eqIdx >= 0) segment.substring(eqIdx + 1) else ""
            val key = runCatching { URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name()) }.getOrNull()
                ?: continue
            val value = runCatching { URLDecoder.decode(rawValue, StandardCharsets.UTF_8.name()) }.getOrNull()
                ?: continue
            map[key] = value
        }
        return map
    }
}
