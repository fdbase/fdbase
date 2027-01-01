package com.fdbase.mobile.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Zero-content-leak push wake-up envelope.
 *
 * Push providers (FCM on the `play` flavor or UnifiedPush distributors on the `foss` flavor)
 * must ONLY carry opaque wake-up routing metadata. Business message bodies, titles, approval
 * parameters, and credentials are NEVER transmitted over third-party push relays; the app
 * fetches real payloads exclusively over SPKI-pinned TLS after wake-up.
 */
@Serializable
data class ZeroLeakPushPayload(
    @SerialName("event_id")
    val eventId: String,
    @SerialName("kind")
    val kind: String,
    @SerialName("server_id")
    val serverId: String,
    @SerialName("target_route")
    val targetRoute: String,
)

/**
 * Result of sanitizing a raw incoming push data map into a [ZeroLeakPushPayload].
 */
data class PushSanitizationResult(
    val payload: ZeroLeakPushPayload,
    val strippedKeys: Set<String>,
)

/**
 * Enforces the zero-content-leak allowlist for push notification payloads.
 *
 * Only `eventId` (`event_id`), `kind`, `serverId` (`server_id`), and `targetRoute` (`target_route`)
 * are accepted. All sensitive or business-content keys (`body`, `message`, `content`, `title`,
 * `token`, `secret`, `parameters`, etc.) and any unknown fields are unconditionally stripped and
 * reported in [PushSanitizationResult.strippedKeys].
 */
object PushPayloadSanitizer {

    val ALLOWED_KEYS: Set<String> = setOf(
        "eventId",
        "event_id",
        "kind",
        "serverId",
        "server_id",
        "targetRoute",
        "target_route",
    )

    val FORBIDDEN_CONTENT_KEYS: Set<String> = setOf(
        "body",
        "message",
        "content",
        "title",
        "subtitle",
        "summary",
        "preview",
        "snippet",
        "token",
        "access_token",
        "refresh_token",
        "secret",
        "password",
        "authorization",
        "parameters",
        "params",
        "payload",
        "data",
    )

    private val SAFE_ID_REGEX = Regex("""^[A-Za-z0-9._:-]{1,128}$""")

    /**
     * Strict wake-up route guard for incoming push payloads.
     *
     * Rejects queries (`?`), fragments (`#`), backslashes (`\`), control/whitespace characters
     * (`<= 0x20` or `0x7F`), repeated slashes (`//` outside `fdb://`), and extra colons (`:`
     * outside `fdb://`), then delegates to [FdbDeepLinkParser.parse] (with multi-round percent
     * decoding traversal protection) and allows ONLY authenticated internal workspace routes.
     */
    fun isSafePushWakeupRoute(raw: String): Boolean {
        if (!raw.startsWith("fdb://")) return false
        if (raw.any { it.code <= 0x20 || it.code == 0x7F }) return false
        if ('?' in raw || '#' in raw || '\\' in raw) return false
        val remainder = raw.removePrefix("fdb://")
        if (remainder.isEmpty()) return false
        if ("//" in remainder || ':' in remainder) return false

        return when (FdbDeepLinkParser.parse(raw)) {
            is FdbRoute.Hub,
            is FdbRoute.Chat,
            is FdbRoute.Approvals,
            is FdbRoute.ApprovalDetail,
            is FdbRoute.Spaces,
            is FdbRoute.SpaceDetail,
            is FdbRoute.Settings,
            is FdbRoute.VoiceCapture,
            is FdbRoute.ExtensionView,
            is FdbRoute.KnowledgeBase,
            is FdbRoute.Tables,
            is FdbRoute.Calendar,
            is FdbRoute.Ontology,
            is FdbRoute.Memory -> true

            null,
            is FdbRoute.PairConfirm,
            is FdbRoute.AuthCallback,
            is FdbRoute.Onboarding -> false
        }
    }

    /**
     * Sanitizes [rawData] by keeping only allowlisted wake-up fields and stripping every
     * non-allowlisted key (including business content and credential fields).
     *
     * Returns `null` if any required allowlisted field is missing, blank, duplicated across
     * camelCase and snake_case keys, or fails structural validation (e.g., `targetRoute` is
     * not an allowed internal workspace `fdb://` deep link).
     */
    fun sanitize(rawData: Map<String, String?>): PushSanitizationResult? {
        val stripped = linkedSetOf<String>()
        for (key in rawData.keys) {
            if (key !in ALLOWED_KEYS) {
                stripped.add(key)
            }
        }

        val eventId = resolveUniqueField(rawData, "eventId", "event_id") ?: return null
        val kind = rawData["kind"]?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val serverId = resolveUniqueField(rawData, "serverId", "server_id") ?: return null
        val targetRoute = resolveUniqueField(rawData, "targetRoute", "target_route") ?: return null

        if (!SAFE_ID_REGEX.matches(eventId)) return null
        if (!SAFE_ID_REGEX.matches(kind)) return null
        if (!SAFE_ID_REGEX.matches(serverId)) return null
        if (!isSafePushWakeupRoute(targetRoute)) return null

        return PushSanitizationResult(
            payload = ZeroLeakPushPayload(
                eventId = eventId,
                kind = kind,
                serverId = serverId,
                targetRoute = targetRoute,
            ),
            strippedKeys = stripped.toSet(),
        )
    }

    /**
     * Strict validation variant that rejects any raw map containing forbidden content or
     * credential keys (useful for outbound server-contract / self-audit checks).
     */
    fun requireZeroLeak(rawData: Map<String, String?>): ZeroLeakPushPayload {
        val offending = rawData.keys.filter { key ->
            val lower = key.lowercase(java.util.Locale.ROOT)
            lower in FORBIDDEN_CONTENT_KEYS || key !in ALLOWED_KEYS
        }
        require(offending.isEmpty()) {
            "Push payload contains forbidden non-allowlisted keys: ${offending.sorted().joinToString(", ")}"
        }
        val result = sanitize(rawData)
        return requireNotNull(result) {
            "Push payload missing required wake-up fields (eventId, kind, serverId, targetRoute)"
        }.payload
    }

    private fun resolveUniqueField(
        rawData: Map<String, String?>,
        camelKey: String,
        snakeKey: String,
    ): String? {
        val hasCamel = camelKey in rawData
        val hasSnake = snakeKey in rawData
        if (hasCamel && hasSnake) return null
        val raw = if (hasCamel) rawData[camelKey] else rawData[snakeKey]
        return raw?.trim()?.takeIf { it.isNotEmpty() }
    }
}
