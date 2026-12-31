package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.ErrorCause
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.common.HumanErrorPresenter
import com.fdbase.mobile.core.model.ProblemError
import com.fdbase.mobile.core.security.SpkiPinMismatchException
import com.fdbase.mobile.core.security.UntrustedCertificateException
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/**
 * Exception representing an RFC 9457 `application/problem+json` (including Huma 422 field errors)
 * response returned by `fdbased`.
 */
class ApiProblemException(
    val problem: ProblemError,
    cause: Throwable? = null,
) : IOException(
    "HTTP ${problem.status} (${problem.code ?: problem.title ?: "problem"})",
    cause,
)

/**
 * Exception representing a non-2xx HTTP response whose body was not an RFC 9457 JSON payload.
 */
class UnexpectedHttpStatusException(
    val status: Int,
    val rawBody: String?,
) : IOException("HTTP $status")

/**
 * Parses non-2xx HTTP payloads and maps network/TLS/problem exceptions to L0-safe [HumanError].
 */
object NetworkErrorMapper {
    fun parseHttpFailure(
        status: Int,
        contentType: String?,
        body: String?,
        json: Json = FdbNetworkJson.instance,
    ): IOException {
        val trimmed = body?.trim().orEmpty()
        val looksLikeProblemJson = contentType?.contains("problem+json", ignoreCase = true) == true ||
            (trimmed.startsWith("{") && (trimmed.contains("\"status\"") || trimmed.contains("\"errors\"") || trimmed.contains("\"code\"") || trimmed.contains("\"detail\"")))
        if (looksLikeProblemJson && trimmed.isNotEmpty()) {
            val parsed = runCatching {
                json.decodeFromString(ProblemError.serializer(), trimmed)
            }.getOrNull()
            if (parsed != null) {
                val normalized = if (parsed.status == 500 && status != 500) {
                    parsed.copy(status = status)
                } else {
                    parsed
                }
                return ApiProblemException(normalized)
            }
        }
        return UnexpectedHttpStatusException(status = status, rawBody = trimmed.take(1024).ifEmpty { null })
    }

    fun toHumanError(
        throwable: Throwable,
        locale: ErrorLocale = ErrorLocale.ZH,
    ): HumanError {
        if (throwable is CancellationException) throw throwable

        val cause = toErrorCause(throwable)
        return HumanErrorPresenter.present(cause, locale)
    }

    fun toErrorCause(throwable: Throwable): ErrorCause {
        findCause<SpkiPinMismatchException>(throwable)?.let { pinEx ->
            return ErrorCause.SpkiPinMismatch(
                expectedFingerprint = pinEx.expectedPins.firstOrNull(),
                actualFingerprint = pinEx.actualSpkiSha256,
            )
        }
        findCause<UntrustedCertificateException>(throwable)?.let { untrusted ->
            return ErrorCause.TlsError(
                rawDetail = "host=${untrusted.host} subject=${untrusted.subjectDn} spki=${untrusted.spkiSha256}",
            )
        }
        return when (throwable) {
            is ApiProblemException -> ErrorCause.Problem(throwable.problem)
            is UnexpectedHttpStatusException -> ErrorCause.HttpStatus(throwable.status, throwable.rawBody)
            is SocketTimeoutException, is InterruptedIOException -> ErrorCause.Timeout(throwable.message)
            is SSLException -> ErrorCause.TlsError(throwable.message)
            is UnknownHostException,
            is ConnectException,
            is NoRouteToHostException,
            is IOException -> ErrorCause.NetworkUnavailable(throwable.message)
            else -> ErrorCause.Unexpected(throwable)
        }
    }

    private inline fun <reified T : Throwable> findCause(root: Throwable): T? {
        var current: Throwable? = root
        var depth = 0
        while (current != null && depth < 12) {
            if (current is T) return current
            current = current.cause
            depth++
        }
        return null
    }
}
