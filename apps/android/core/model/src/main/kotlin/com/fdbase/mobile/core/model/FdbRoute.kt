package com.fdbase.mobile.core.model

import kotlinx.serialization.Serializable
import java.net.URI
import java.nio.charset.StandardCharsets

@Serializable
sealed interface FdbRoute {
    @Serializable
    data object Onboarding : FdbRoute

    @Serializable
    data object Hub : FdbRoute

    @Serializable
    data class Chat(val conversationId: String? = null) : FdbRoute

    @Serializable
    data object Approvals : FdbRoute

    @Serializable
    data class ApprovalDetail(val approvalId: String) : FdbRoute

    @Serializable
    data object Spaces : FdbRoute

    @Serializable
    data class SpaceDetail(val slug: String) : FdbRoute

    @Serializable
    data object Settings : FdbRoute

    @Serializable
    data object VoiceCapture : FdbRoute

    @Serializable
    data class ExtensionView(
        val pluginSlug: String,
        val slotId: String? = null,
    ) : FdbRoute

    @Serializable
    data class KnowledgeBase(
        val spaceSlug: String,
    ) : FdbRoute

    @Serializable
    data class Tables(
        val spaceSlug: String,
        val tableId: String? = null,
    ) : FdbRoute

    @Serializable
    data class Calendar(
        val spaceSlug: String? = null,
    ) : FdbRoute

    @Serializable
    data class Ontology(
        val spaceSlug: String,
        val namespace: String? = null,
    ) : FdbRoute

    @Serializable
    data class Memory(
        val spaceSlug: String,
    ) : FdbRoute

    @Serializable
    data class PairConfirm(val origin: String, val code: String) : FdbRoute {
        override fun toString(): String = "PairConfirm(origin=$origin, code=[REDACTED])"
    }

    @Serializable
    data class AuthCallback(
        val rawUri: String,
        val code: String? = null,
        val state: String? = null,
        val origin: String? = null,
        val error: String? = null,
        val errorDescription: String? = null,
    ) : FdbRoute {
        override fun toString(): String =
            "AuthCallback(origin=$origin, hasCode=${!code.isNullOrBlank()}, " +
                "hasState=${!state.isNullOrBlank()}, error=$error)"
    }
}

object FdbDeepLinkParser {
    private val EXTENSION_SLUG_REGEX = Regex("^[a-z][a-z0-9-]{0,63}$")

    fun parse(rawUri: String): FdbRoute? {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7F }) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        if (!uri.scheme.equals("fdb", ignoreCase = true)) return null

        val host = uri.host?.lowercase().orEmpty()
        val segments = parseSafePathSegments(uri.rawPath) ?: return null
        val query = parseQuery(uri.rawQuery) ?: return null

        return when (host) {
            "pair" -> {
                if (segments.isNotEmpty()) return null
                val origin = query["origin"]?.trim()?.takeIf { it.isNotEmpty() } ?: return null
                val code = query["code"]?.trim()?.takeIf { it.isNotEmpty() } ?: return null
                FdbRoute.PairConfirm(origin = origin, code = code)
            }
            "auth-callback" -> {
                if (segments.isNotEmpty()) return null
                buildAuthCallback(trimmed, query)
            }
            "auth" -> {
                if (segments.size == 1 && segments[0].equals("callback", ignoreCase = true)) {
                    buildAuthCallback(trimmed, query)
                } else {
                    null
                }
            }
            "voice", "voice-capture" -> {
                if (segments.isNotEmpty()) return null
                FdbRoute.VoiceCapture
            }
            "hub" -> {
                if (segments.isNotEmpty()) return null
                FdbRoute.Hub
            }
            "chat" -> {
                if (segments.size > 1) return null
                FdbRoute.Chat(conversationId = segments.firstOrNull())
            }
            "approvals" -> {
                if (segments.size > 1) return null
                val id = segments.firstOrNull()
                if (id != null) FdbRoute.ApprovalDetail(approvalId = id) else FdbRoute.Approvals
            }
            "spaces" -> {
                if (segments.size > 1) return null
                val slug = segments.firstOrNull()
                if (slug != null) FdbRoute.SpaceDetail(slug = slug) else FdbRoute.Spaces
            }
            "settings" -> {
                if (segments.isNotEmpty()) return null
                FdbRoute.Settings
            }
            "ext" -> {
                if (segments.size > 2) return null
                val slug = segments.firstOrNull()?.takeIf { EXTENSION_SLUG_REGEX.matches(it) } ?: return null
                val slotId = segments.getOrNull(1)
                FdbRoute.ExtensionView(pluginSlug = slug, slotId = slotId)
            }
            "kb" -> {
                if (segments.size != 1) return null
                FdbRoute.KnowledgeBase(spaceSlug = segments[0])
            }
            "tables" -> {
                if (segments.isEmpty() || segments.size > 2) return null
                FdbRoute.Tables(spaceSlug = segments[0], tableId = segments.getOrNull(1))
            }
            "calendar" -> {
                if (segments.size > 1) return null
                FdbRoute.Calendar(spaceSlug = segments.firstOrNull())
            }
            "ontology" -> {
                if (segments.isEmpty() || segments.size > 2) return null
                FdbRoute.Ontology(spaceSlug = segments[0], namespace = segments.getOrNull(1))
            }
            "memory" -> {
                if (segments.size != 1) return null
                FdbRoute.Memory(spaceSlug = segments[0])
            }
            else -> null
        }
    }

    private fun buildAuthCallback(rawUri: String, query: Map<String, String>): FdbRoute.AuthCallback =
        FdbRoute.AuthCallback(
            rawUri = rawUri,
            code = query["code"]?.trim()?.takeIf { it.isNotEmpty() },
            state = query["state"]?.trim()?.takeIf { it.isNotEmpty() },
            origin = query["origin"]?.trim()?.takeIf { it.isNotEmpty() },
            error = query["error"]?.trim()?.takeIf { it.isNotEmpty() },
            errorDescription = query["error_description"]?.trim()?.takeIf { it.isNotEmpty() },
        )

    /**
     * Parses and validates URI path segments fail-closed, rejecting `.` and `..` dot traversal
     * (raw or percent-encoded, including nested `%252e%252e`), backslashes, embedded slashes,
     * malformed percent-encoding, and control characters.
     */
    private fun parseSafePathSegments(rawPath: String?): List<String>? {
        if (rawPath.isNullOrEmpty() || rawPath == "/") return emptyList()
        if (rawPath.contains('\\')) return null

        // Multi-round decode check on the raw path to defeat double-encoded traversal
        var probe: String = rawPath
        repeat(3) {
            val decoded = rfc3986PercentDecode(probe) ?: return null
            if (decoded.contains('\\')) return null
            for (seg in decoded.split('/')) {
                if (seg == "." || seg == "..") return null
            }
            if (decoded == probe) return@repeat
            probe = decoded
        }

        val out = mutableListOf<String>()
        for (rawSeg in rawPath.split('/')) {
            if (rawSeg.isEmpty()) continue
            val decoded = rfc3986PercentDecode(rawSeg) ?: return null
            if (decoded.isEmpty() ||
                decoded == "." ||
                decoded == ".." ||
                decoded.contains('/') ||
                decoded.contains('\\')
            ) {
                return null
            }
            out.add(decoded)
        }
        return out
    }

    /**
     * Strict RFC 3986 query decoding: decodes `%XX` UTF-8 octets and preserves literal `+`
     * (never converting `+` into space). Rejects malformed percent-encoding and control chars.
     */
    private fun parseQuery(rawQuery: String?): Map<String, String>? {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val result = linkedMapOf<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val rawKey = if (idx >= 0) pair.substring(0, idx) else pair
            val rawVal = if (idx >= 0) pair.substring(idx + 1) else ""
            val key = rfc3986PercentDecode(rawKey) ?: return null
            val value = rfc3986PercentDecode(rawVal) ?: return null
            result[key] = value
        }
        return result
    }

    private fun rfc3986PercentDecode(input: String): String? {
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
