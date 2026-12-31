package com.fdbase.mobile.core.common

import com.fdbase.mobile.core.model.ProblemError

enum class ErrorRecoveryAction {
    RETRY,
    SIGN_IN_AGAIN,
    CHECK_NETWORK,
    TRUST_CERTIFICATE,
    UPGRADE_APP,
    CONTACT_ADMIN,
    FIX_INPUT,
    DISMISS,
}

enum class ErrorLocale {
    ZH,
    EN,
}

data class HumanFieldError(
    val field: String,
    val message: String,
)

/**
 * Calm, end-user-safe error model (L0 UI).
 *
 * [title] and [message] MUST NEVER contain raw stack traces, `Throwable.message`,
 * HTTP status code strings, or infrastructure jargon. Technical details belong strictly
 * inside [diagnostic] for collapsible L2 engineering disclosure.
 */
data class HumanError(
    val title: String,
    val message: String,
    val recoveryAction: ErrorRecoveryAction,
    val fieldErrors: List<HumanFieldError> = emptyList(),
    val diagnostic: String? = null,
)

sealed interface ErrorCause {
    data class Problem(val problem: ProblemError) : ErrorCause
    data class HttpStatus(val status: Int, val rawBody: String? = null) : ErrorCause
    data class NetworkUnavailable(val rawDetail: String? = null) : ErrorCause
    data class Timeout(val rawDetail: String? = null) : ErrorCause
    data class TlsError(val rawDetail: String? = null) : ErrorCause
    data class SpkiPinMismatch(
        val expectedFingerprint: String? = null,
        val actualFingerprint: String? = null,
    ) : ErrorCause

    data class VersionHardBlocked(
        val clientVersion: String,
        val requiredVersion: String,
    ) : ErrorCause

    data class Unexpected(val throwable: Throwable) : ErrorCause
}
