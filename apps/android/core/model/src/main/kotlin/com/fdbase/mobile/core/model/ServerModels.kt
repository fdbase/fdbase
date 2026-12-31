package com.fdbase.mobile.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ServerProfile(
    val id: String,
    val name: String,
    @SerialName("base_url")
    val baseUrl: String,
    @SerialName("spki_pin_sha256")
    val spkiPinSha256: String? = null,
    @SerialName("added_at_epoch_ms")
    val addedAtEpochMs: Long = 0L,
    @SerialName("last_connected_at_epoch_ms")
    val lastConnectedAtEpochMs: Long? = null,
    @SerialName("server_version")
    val serverVersion: String? = null,
    @SerialName("is_active")
    val isActive: Boolean = false,
)

@Serializable
data class MinClientVersion(
    val desktop: String? = null,
    val ios: String? = null,
    val android: String? = null,
)

@Serializable
data class ServerCapabilities(
    @SerialName("server_version")
    val serverVersion: String = "0.0.0",
    @SerialName("api_version")
    val apiVersion: String = "v1",
    @SerialName("ws_protocol_version")
    val wsProtocolVersion: Int = 1,
    @SerialName("min_desktop_version")
    val minDesktopVersion: String? = null,
    @SerialName("min_client_version")
    val minClientVersion: MinClientVersion? = null,
    @SerialName("hard_block_below")
    val hardBlockBelow: String? = null,
    @SerialName("setup_required")
    val setupRequired: Boolean = false,
    @SerialName("setup_token_required")
    val setupTokenRequired: Boolean = false,
    @SerialName("password_login_enabled")
    val passwordLoginEnabled: Boolean = true,
    @SerialName("oidc_enabled")
    val oidcEnabled: Boolean = false,
    @SerialName("enabled_plugins")
    val enabledPlugins: List<String> = emptyList(),
    val features: List<String> = emptyList(),
) {
    fun isPluginEnabled(pluginId: String): Boolean {
        val clean = pluginId.trim()
        if (clean.isEmpty()) return false
        return enabledPlugins.any { it.equals(clean, ignoreCase = true) }
    }
}

sealed interface VersionSkewState {
    data object Compatible : VersionSkewState

    data class Warn(
        val clientVersion: String,
        val recommendedMinVersion: String,
    ) : VersionSkewState

    data class HardBlock(
        val clientVersion: String,
        val hardBlockBelow: String,
    ) : VersionSkewState
}

object VersionSkewEvaluator {
    fun evaluate(
        clientVersion: String,
        capabilities: ServerCapabilities,
    ): VersionSkewState {
        val hardBlock = capabilities.hardBlockBelow?.trim()?.takeIf { it.isNotEmpty() }
        if (hardBlock != null && compareSemver(clientVersion, hardBlock) < 0) {
            return VersionSkewState.HardBlock(
                clientVersion = clientVersion,
                hardBlockBelow = hardBlock,
            )
        }
        val minRecommended = capabilities.minClientVersion?.android?.trim()?.takeIf { it.isNotEmpty() }
            ?: capabilities.minDesktopVersion?.trim()?.takeIf { it.isNotEmpty() }
        if (minRecommended != null && compareSemver(clientVersion, minRecommended) < 0) {
            return VersionSkewState.Warn(
                clientVersion = clientVersion,
                recommendedMinVersion = minRecommended,
            )
        }
        return VersionSkewState.Compatible
    }

    internal fun compareSemver(a: String, b: String): Int {
        val pa = parseSemverCore(a)
        val pb = parseSemverCore(b)
        for (i in 0 until 3) {
            if (pa[i] != pb[i]) return pa[i].compareTo(pb[i])
        }
        return 0
    }

    private fun parseSemverCore(raw: String): IntArray {
        val clean = raw.trim().removePrefix("v").substringBefore("-").substringBefore("+")
        val parts = clean.split(".")
        return IntArray(3) { idx -> parts.getOrNull(idx)?.toIntOrNull() ?: 0 }
    }
}

@Serializable
enum class AuthMethod {
    @SerialName("bearer")
    BEARER,

    @SerialName("cookie")
    COOKIE,
}

@Serializable
data class UserProfile(
    val id: String,
    val username: String = "",
    @SerialName("display_name")
    val displayName: String = username,
    val email: String? = null,
    @SerialName("avatar_url")
    val avatarUrl: String? = null,
    @SerialName("avatar_color")
    val avatarColor: String? = null,
    val role: String? = null,
    val status: String? = null,
    val roles: List<String> = emptyList(),
)

@Serializable
data class OrgSummary(
    val id: String,
    val name: String,
    val slug: String = "",
    val mode: String? = null,
) {
    val isPersonalMode: Boolean
        get() = mode?.trim()?.equals(ORG_MODE_OPC, ignoreCase = true) == true

    companion object {
        const val ORG_MODE_OPC: String = "opc"
        const val ORG_MODE_ENTERPRISE: String = "enterprise"
    }
}

@Serializable
data class AuthSession(
    @SerialName("server_id")
    val serverId: String,
    @SerialName("session_id")
    val sessionId: String? = null,
    @SerialName("token_id")
    val tokenId: String? = null,
    @SerialName("expires_at")
    val expiresAt: String? = null,
    val scopes: List<String> = emptyList(),
    @SerialName("auth_method")
    val authMethod: AuthMethod = AuthMethod.BEARER,
    val user: UserProfile,
    val org: OrgSummary? = null,
)

@Serializable
data class PairCodePreview(
    @SerialName("org_name")
    val orgName: String,
    val origin: String,
    val username: String,
    @SerialName("display_name")
    val displayName: String,
    @SerialName("expires_at")
    val expiresAt: String,
)

@Serializable
data class PairCodeRedeemResult(
    val token: String? = null,
    @SerialName("desktop_token")
    val desktopToken: String = "",
    @SerialName("desktop_token_id")
    val desktopTokenId: String? = null,
    @SerialName("desktop_token_expires_at")
    val desktopTokenExpiresAt: String? = null,
    @SerialName("desktop_token_scopes")
    val desktopTokenScopes: List<String> = emptyList(),
    @SerialName("session_id")
    val sessionId: String? = null,
    val user: UserProfile,
    val org: OrgSummary? = null,
) {
    val effectiveBearerToken: String
        get() = token?.takeIf { it.isNotBlank() } ?: desktopToken

    override fun toString(): String =
        "PairCodeRedeemResult(token=${if (token == null) "null" else "[REDACTED]"}, " +
            "desktopToken=[REDACTED], desktopTokenId=$desktopTokenId, " +
            "sessionId=$sessionId, user=${user.username.ifBlank { user.email.orEmpty() }}, org=${org?.name})"
}

@Serializable
data class OidcProvider(
    val slug: String,
    @SerialName("display_name")
    val displayName: String,
    val issuer: String? = null,
    @SerialName("icon_url")
    val iconUrl: String? = null,
)

@Serializable
data class BrandPalette(
    val canvasLight: String? = null,
    val canvasDark: String? = null,
    val surfaceLight: String? = null,
    val surfaceDark: String? = null,
    val borderLight: String? = null,
    val borderDark: String? = null,
    val accentColor: String? = null,
    val accentColorDark: String? = null,
    val inkMutedLight: String? = null,
    val inkMutedDark: String? = null,
)

@Serializable
data class BrandAssets(
    val logoUrl: String? = null,
    val logoDarkUrl: String? = null,
    val faviconUrl: String? = null,
    val markUrl: String? = null,
)

@Serializable
data class BrandConfig(
    val brandName: String = "FDBase",
    val brandNameZh: String? = null,
    val tagline: String? = null,
    val defaultLocale: String? = null,
    val palette: BrandPalette? = null,
    val assets: BrandAssets? = null,
)

@Serializable
enum class ThemeMode {
    @SerialName("system")
    SYSTEM,

    @SerialName("light")
    LIGHT,

    @SerialName("dark")
    DARK,
}
