package com.fdbase.mobile.core.security

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Per-server authentication secrets and pinned TLS fingerprints stored in [CredentialVault].
 *
 * All secret fields are redacted in [toString] so accidental logging never leaks credentials.
 */
@Serializable
data class ServerCredentials(
    @SerialName("bearer_token")
    val bearerToken: String? = null,
    @SerialName("session_cookie")
    val sessionCookie: String? = null,
    @SerialName("refresh_hint")
    val refreshHint: String? = null,
    @SerialName("session_id")
    val sessionId: String? = null,
    @SerialName("token_expires_at")
    val tokenExpiresAt: String? = null,
    @SerialName("spki_pins")
    val spkiPins: Set<String> = emptySet(),
) {
    val hasAuthSecret: Boolean
        get() = !bearerToken.isNullOrBlank() || !sessionCookie.isNullOrBlank()

    override fun toString(): String =
        "ServerCredentials(" +
            "bearerToken=${if (bearerToken.isNullOrEmpty()) "null" else "[REDACTED]"}, " +
            "sessionCookie=${if (sessionCookie.isNullOrEmpty()) "null" else "[REDACTED]"}, " +
            "refreshHint=${if (refreshHint.isNullOrEmpty()) "null" else "[REDACTED]"}, " +
            "sessionId=${if (sessionId.isNullOrEmpty()) "null" else "[REDACTED]"}, " +
            "tokenExpiresAt=$tokenExpiresAt, " +
            "spkiPinsCount=${spkiPins.size})"
}

/**
 * Contract for hardware-backed per-server credential storage (Android Keystore + Google Tink + DataStore).
 */
interface CredentialVault {
    suspend fun saveCredentials(serverId: String, credentials: ServerCredentials)

    suspend fun readCredentials(serverId: String): ServerCredentials?

    suspend fun saveBearerToken(serverId: String, token: String)

    suspend fun readBearerToken(serverId: String): String?

    suspend fun saveSessionCookie(serverId: String, cookie: String)

    suspend fun readSessionCookie(serverId: String): String?

    suspend fun saveSpkiPins(serverId: String, pins: Set<String>)

    suspend fun readSpkiPins(serverId: String): Set<String>

    suspend fun clearServer(serverId: String)

    suspend fun savePendingOidcSession(session: OidcPkceSession) = Unit

    suspend fun readPendingOidcSession(): OidcPkceSession? = null

    suspend fun clearPendingOidcSession() = Unit
}
