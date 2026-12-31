package com.fdbase.mobile.core.security

import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * Ephemeral RFC 7636 PKCE + CSRF state session for OIDC login via Chrome Custom Tabs.
 *
 * Serializable so it can be persisted encrypted in [TinkCredentialVault] across Android
 * process death while the user authenticates in Chrome Custom Tabs.
 */
@Serializable
data class OidcPkceSession(
    @SerialName("provider_slug")
    val providerSlug: String,
    val state: String,
    @SerialName("code_verifier")
    val codeVerifier: String,
    @SerialName("code_challenge")
    val codeChallenge: String,
    @SerialName("code_challenge_method")
    val codeChallengeMethod: String = "S256",
    @SerialName("created_at_epoch_ms")
    val createdAtEpochMs: Long,
    @SerialName("server_origin")
    val serverOrigin: String? = null,
    @SerialName("created_at_elapsed_ms")
    val createdAtElapsedMs: Long? = null,
) {
    override fun toString(): String =
        "OidcPkceSession(providerSlug=$providerSlug, serverOrigin=$serverOrigin, " +
            "state=[REDACTED], codeVerifier=[REDACTED], codeChallengeMethod=$codeChallengeMethod)"
}

sealed interface OidcCallbackVerification {
    data class Verified(
        val code: String,
        val codeVerifier: String,
        val providerSlug: String,
    ) : OidcCallbackVerification

    data object StateMismatch : OidcCallbackVerification

    data object SessionExpired : OidcCallbackVerification

    data object MissingAuthorizationCode : OidcCallbackVerification

    data class ProviderError(
        val error: String,
        val description: String? = null,
    ) : OidcCallbackVerification
}

/**
 * Coordinates RFC 7636 S256 PKCE generation, Chrome Custom Tabs intent creation (zero WebView),
 * encrypted persistence across process death, and upstream `fdbased` desktop OIDC callback verification.
 */
class OidcPkceCoordinator(
    private val secureRandom: SecureRandom = SecureRandom(),
    private val clockEpochMs: () -> Long = { System.currentTimeMillis() },
    private val monotonicClockMs: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    fun generateCodeVerifier(entropyBytes: Int = DEFAULT_VERIFIER_BYTES): String {
        require(entropyBytes in 32..96) {
            "RFC 7636 code_verifier entropy must be between 32 and 96 bytes"
        }
        val bytes = ByteArray(entropyBytes)
        secureRandom.nextBytes(bytes)
        return base64UrlNoPad(bytes)
    }

    fun generateState(entropyBytes: Int = DEFAULT_STATE_BYTES): String {
        require(entropyBytes >= 16) { "CSRF state entropy must be at least 16 bytes" }
        val bytes = ByteArray(entropyBytes)
        secureRandom.nextBytes(bytes)
        return base64UrlNoPad(bytes)
    }

    fun computeS256CodeChallenge(codeVerifier: String): String {
        require(codeVerifier.length in 43..128) {
            "RFC 7636 code_verifier length must be 43..128 characters"
        }
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(codeVerifier.toByteArray(StandardCharsets.US_ASCII))
        return base64UrlNoPad(digest)
    }

    fun createSession(
        providerSlug: String,
        serverOrigin: String? = null,
        allowDebugLoopbackHttp: Boolean = false,
    ): OidcPkceSession {
        val cleanSlug = providerSlug.trim()
        require(cleanSlug.isNotEmpty() && SAFE_SLUG_REGEX.matches(cleanSlug)) {
            "Invalid OIDC provider slug"
        }
        val normalizedOrigin = serverOrigin?.let { raw ->
            when (val res = PairCodeUriValidator.validateOrigin(raw, allowDebugLoopbackHttp)) {
                is OriginValidationResult.Valid -> res.normalizedOrigin
                is OriginValidationResult.Invalid -> throw IllegalArgumentException(
                    "Invalid OIDC server origin: ${res.reason}",
                )
            }
        }
        val verifier = generateCodeVerifier()
        val challenge = computeS256CodeChallenge(verifier)
        val state = generateState()
        return OidcPkceSession(
            providerSlug = cleanSlug,
            state = state,
            codeVerifier = verifier,
            codeChallenge = challenge,
            codeChallengeMethod = "S256",
            createdAtEpochMs = clockEpochMs(),
            serverOrigin = normalizedOrigin,
            createdAtElapsedMs = monotonicClockMs(),
        )
    }

    fun buildAuthorizationUrl(
        serverOrigin: String,
        redirectUri: String = DEFAULT_REDIRECT_URI,
        session: OidcPkceSession,
        allowDebugLoopbackHttp: Boolean = false,
    ): String {
        val originValidation = PairCodeUriValidator.validateOrigin(
            rawOrigin = serverOrigin,
            allowDebugLoopbackHttp = allowDebugLoopbackHttp,
        )
        val normalizedOrigin = when (originValidation) {
            is OriginValidationResult.Valid -> originValidation.normalizedOrigin
            is OriginValidationResult.Invalid -> throw IllegalArgumentException(
                "Invalid OIDC server origin: ${originValidation.reason}",
            )
        }
        val encodedRedirect = rfc3986Encode(redirectUri)
        val encodedState = rfc3986Encode(session.state)
        val encodedChallenge = rfc3986Encode(session.codeChallenge)
        val encodedMethod = rfc3986Encode(session.codeChallengeMethod)
        return "$normalizedOrigin/api/v1/auth/oidc/${session.providerSlug}/login" +
            "?client=$CLIENT_MODE_DESKTOP" +
            "&redirect_uri=$encodedRedirect" +
            "&state=$encodedState" +
            "&code_challenge=$encodedChallenge" +
            "&code_challenge_method=$encodedMethod"
    }

    fun buildCustomTabsIntent(toolbarColorArgb: Int? = null): CustomTabsIntent {
        val builder = CustomTabsIntent.Builder()
            .setShowTitle(true)
            .setUrlBarHidingEnabled(false)
            .setShareState(CustomTabsIntent.SHARE_STATE_OFF)
        if (toolbarColorArgb != null) {
            builder.setDefaultColorSchemeParams(
                CustomTabColorSchemeParams.Builder()
                    .setToolbarColor(toolbarColorArgb)
                    .build(),
            )
        }
        return builder.build()
    }

    fun verifyCallback(
        expectedSession: OidcPkceSession,
        callbackUri: String,
        maxSessionAgeMs: Long = DEFAULT_MAX_SESSION_AGE_MS,
        allowDebugLoopbackHttp: Boolean = false,
    ): OidcCallbackVerification {
        if (isSessionExpired(expectedSession, maxSessionAgeMs)) {
            return OidcCallbackVerification.SessionExpired
        }

        val parsed = runCatching { URI(callbackUri.trim()) }.getOrNull()
            ?: return OidcCallbackVerification.StateMismatch
        if (!isSupportedCallbackUri(parsed)) {
            return OidcCallbackVerification.StateMismatch
        }

        val params = parseQueryParameters(parsed.rawQuery)
            ?: return OidcCallbackVerification.StateMismatch

        val returnedState = params["state"]
        if (returnedState != null) {
            if (returnedState.isEmpty() || !constantTimeEquals(expectedSession.state, returnedState)) {
                return OidcCallbackVerification.StateMismatch
            }
        }

        // Upstream fdbased desktop OIDC callback (`fdb://auth-callback?origin=...&code=...`) does not
        // echo client `state`; verify strong origin binding alongside PKCE S256 code_verifier + expiry.
        // Fail closed if BOTH state is missing AND expectedOrigin is null/unmatched.
        val returnedOriginRaw = params["origin"]?.trim()?.takeIf { it.isNotEmpty() }
        val expectedOrigin = expectedSession.serverOrigin?.trim()?.takeIf { it.isNotEmpty() }
        if (returnedState == null && expectedOrigin == null) {
            return OidcCallbackVerification.StateMismatch
        }
        if (expectedOrigin != null) {
            if (returnedState == null && returnedOriginRaw == null) {
                return OidcCallbackVerification.StateMismatch
            }
            if (returnedOriginRaw != null) {
                val normalizedReturned = when (
                    val checked = PairCodeUriValidator.validateOrigin(returnedOriginRaw, allowDebugLoopbackHttp)
                ) {
                    is OriginValidationResult.Valid -> checked.normalizedOrigin
                    is OriginValidationResult.Invalid -> return OidcCallbackVerification.StateMismatch
                }
                if (!normalizedReturned.equals(expectedOrigin, ignoreCase = true)) {
                    return OidcCallbackVerification.StateMismatch
                }
            }
        } else if (returnedOriginRaw != null) {
            val checked = PairCodeUriValidator.validateOrigin(returnedOriginRaw, allowDebugLoopbackHttp)
            if (checked is OriginValidationResult.Invalid) {
                return OidcCallbackVerification.StateMismatch
            }
        }

        val error = params["error"]
        if (!error.isNullOrBlank()) {
            return OidcCallbackVerification.ProviderError(
                error = error,
                description = params["error_description"],
            )
        }

        val code = params["code"]?.trim()
        if (code.isNullOrEmpty()) {
            return OidcCallbackVerification.MissingAuthorizationCode
        }

        return OidcCallbackVerification.Verified(
            code = code,
            codeVerifier = expectedSession.codeVerifier,
            providerSlug = expectedSession.providerSlug,
        )
    }

    fun serializeSession(session: OidcPkceSession): String =
        sessionJson.encodeToString(OidcPkceSession.serializer(), session)

    fun deserializeSession(raw: String): OidcPkceSession? =
        runCatching {
            sessionJson.decodeFromString(OidcPkceSession.serializer(), raw)
        }.getOrNull()

    suspend fun persistSession(vault: TinkCredentialVault, session: OidcPkceSession) {
        vault.savePendingOidcSession(session)
    }

    suspend fun restoreSession(vault: TinkCredentialVault): OidcPkceSession? =
        vault.readPendingOidcSession()

    suspend fun clearPersistedSession(vault: TinkCredentialVault) {
        vault.clearPendingOidcSession()
    }

    private fun isSessionExpired(session: OidcPkceSession, maxSessionAgeMs: Long): Boolean {
        val wallAge = clockEpochMs() - session.createdAtEpochMs
        if (wallAge > maxSessionAgeMs) {
            return true
        }
        val createdMono = session.createdAtElapsedMs
        if (createdMono != null) {
            val monoAge = monotonicClockMs() - createdMono
            if (monoAge > maxSessionAgeMs) {
                return true
            }
            if (monoAge < 0L && wallAge < -CLOCK_SKEW_TOLERANCE_MS) {
                return true
            }
        } else if (wallAge < -CLOCK_SKEW_TOLERANCE_MS) {
            return true
        }
        return false
    }

    private fun isSupportedCallbackUri(uri: URI): Boolean {
        if (!uri.scheme.equals("fdb", ignoreCase = true)) return false
        val host = uri.host?.lowercase().orEmpty()
        val path = uri.rawPath.orEmpty().trimEnd('/')
        return when (host) {
            "auth-callback" -> path.isEmpty()
            "auth" -> path.equals("/callback", ignoreCase = true)
            else -> false
        }
    }

    private fun base64UrlNoPad(bytes: ByteArray): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    private fun rfc3986Encode(value: String): String =
        URLEncoder.encode(value, StandardCharsets.UTF_8.name())
            .replace("+", "%20")
            .replace("%7E", "~")

    private fun constantTimeEquals(a: String, b: String): Boolean =
        MessageDigest.isEqual(
            a.toByteArray(StandardCharsets.UTF_8),
            b.toByteArray(StandardCharsets.UTF_8),
        )

    private fun parseQueryParameters(rawQuery: String?): Map<String, String>? {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val result = linkedMapOf<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val key = if (idx >= 0) pair.substring(0, idx) else pair
            val value = if (idx >= 0) pair.substring(idx + 1) else ""
            val decodedKey = rfc3986PercentDecode(key) ?: return null
            val decodedValue = rfc3986PercentDecode(value) ?: return null
            result[decodedKey] = decodedValue
        }
        return result
    }

    companion object {
        const val DEFAULT_VERIFIER_BYTES = 64
        const val DEFAULT_STATE_BYTES = 32
        const val DEFAULT_MAX_SESSION_AGE_MS = 10L * 60L * 1000L
        const val DEFAULT_REDIRECT_URI = "fdb://auth-callback"
        const val LEGACY_REDIRECT_URI = "fdb://auth/callback"
        const val CLIENT_MODE_DESKTOP = "desktop"
        private const val CLOCK_SKEW_TOLERANCE_MS = 5_000L
        private val SAFE_SLUG_REGEX = Regex("""^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$""")

        private val sessionJson = Json {
            ignoreUnknownKeys = true
            explicitNulls = false
            coerceInputValues = true
        }

        /**
         * Strict RFC 3986 percent-decoding: decodes `%XX` UTF-8 octets and preserves `+` literally
         * (never converting `+` to a space). Rejects malformed percent escapes and ASCII control chars.
         */
        internal fun rfc3986PercentDecode(input: String): String? {
            if (input.isEmpty()) return ""
            val utf8 = input.toByteArray(StandardCharsets.UTF_8)
            val out = ArrayList<Byte>(utf8.size)
            var idx = 0
            while (idx < utf8.size) {
                val b = utf8[idx].toInt() and 0xFF
                if (b == 0x25) { // '%'
                    if (idx + 2 >= utf8.size) return null
                    val hi = hexNibble(utf8[idx + 1].toInt() and 0xFF) ?: return null
                    val lo = hexNibble(utf8[idx + 2].toInt() and 0xFF) ?: return null
                    out.add(((hi shl 4) or lo).toByte())
                    idx += 3
                } else {
                    out.add(b.toByte())
                    idx += 1
                }
            }
            val decoded = String(out.toByteArray(), StandardCharsets.UTF_8)
            if (decoded.any { it.code < 0x20 || it.code == 0x7F }) return null
            return decoded
        }

        private fun hexNibble(byte: Int): Int? = when (byte) {
            in 0x30..0x39 -> byte - 0x30
            in 0x41..0x46 -> byte - 0x41 + 10
            in 0x61..0x66 -> byte - 0x61 + 10
            else -> null
        }
    }
}
