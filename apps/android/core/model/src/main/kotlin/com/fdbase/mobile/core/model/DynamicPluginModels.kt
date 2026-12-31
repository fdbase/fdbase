package com.fdbase.mobile.core.model

import java.net.URLDecoder
import java.nio.charset.StandardCharsets

sealed interface ToneIrEndpointValidationResult {
    data class Valid(
        val normalizedEndpoint: String,
        val pluginSlug: String,
        val subpath: String,
        val queryParams: Map<String, String> = emptyMap(),
    ) : ToneIrEndpointValidationResult

    data class Invalid(val reason: String) : ToneIrEndpointValidationResult
}

/**
 * Strict fail-closed validator for `tone_ir_endpoint` and extension proxy paths.
 *
 * Only relative paths of the exact form `/api/v1/ext/routes/<plugin-slug>/<subpath>` are permitted.
 * Rejects absolute URLs, protocol-relative URLs (`//`), path traversal (`..`, `%2e%2e`, `%252e%252e`),
 * control characters, backslashes, fragments, XSS vectors, and cross-plugin slug mismatches.
 */
object ToneIrEndpointValidator {
    private const val EXT_ROUTES_PREFIX = "/api/v1/ext/routes/"
    private val VALID_SLUG_REGEX = Regex("^[a-z][a-z0-9-]{0,63}$")
    private val SCHEME_PREFIX_REGEX = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")
    private val XSS_REGEX = Regex(
        "(<\\s*/?\\s*(script|svg|iframe|object|embed|style|math|link|meta)\\b|(javascript|vbscript)\\s*:|data\\s*:\\s*text/html|(^|[\\s\"'`<>/;])on[a-z]{2,20}\\s*=)",
        RegexOption.IGNORE_CASE,
    )

    fun validate(
        rawEndpoint: String?,
        expectedPluginSlug: String? = null,
    ): ToneIrEndpointValidationResult {
        val raw = rawEndpoint?.trim()
        if (raw.isNullOrEmpty()) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint is empty")
        }
        if (raw.any { it.code < 0x20 || it.code == 0x7F } || raw.contains('\\')) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains illegal control characters or backslashes")
        }
        if (raw.contains('#')) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint must not contain fragments")
        }
        if (XSS_REGEX.containsMatchIn(raw)) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains unsafe payload")
        }
        if (SCHEME_PREFIX_REGEX.containsMatchIn(raw)) {
            return ToneIrEndpointValidationResult.Invalid("Absolute URLs are forbidden for tone_ir_endpoint")
        }
        if (raw.startsWith("//")) {
            return ToneIrEndpointValidationResult.Invalid("Protocol-relative '//' is forbidden for tone_ir_endpoint")
        }
        if (!raw.startsWith(EXT_ROUTES_PREFIX)) {
            return ToneIrEndpointValidationResult.Invalid(
                "tone_ir_endpoint must be a relative path starting with '$EXT_ROUTES_PREFIX<slug>/'",
            )
        }

        val queryIdx = raw.indexOf('?')
        val rawPath = if (queryIdx >= 0) raw.substring(0, queryIdx) else raw
        val rawQuery = if (queryIdx >= 0) raw.substring(queryIdx + 1) else null

        if (rawPath.contains("//")) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint must not contain '//'")
        }

        // Check multiple percent-decoding passes on the path to defeat encoded traversal (%2e%2e, %252e%252e, %2f, %5c)
        val pathVariants = mutableListOf(rawPath)
        var current = rawPath
        repeat(3) {
            val decoded = strictPercentDecode(current)
                ?: return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains malformed percent-encoding")
            if (decoded == current) return@repeat
            pathVariants.add(decoded)
            current = decoded
        }
        val extra = strictPercentDecode(current)
        if (extra == null || extra != current) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains excessive nested percent-encoding")
        }

        for (variant in pathVariants) {
            if (variant.contains('\\') || variant.any { it.code < 0x20 || it.code == 0x7F } || XSS_REGEX.containsMatchIn(variant)) {
                return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains unsafe decoded characters")
            }
            if (variant.contains("//")) {
                return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint decoded path contains '//'")
            }
            val segments = variant.split('/')
            for (seg in segments) {
                if (seg == "." || seg == ".." || seg.contains("..")) {
                    return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint must not contain path traversal ('..')")
                }
            }
        }

        val remainder = rawPath.removePrefix(EXT_ROUTES_PREFIX)
        val firstSlash = remainder.indexOf('/')
        if (firstSlash <= 0 || firstSlash >= remainder.length - 1) {
            return ToneIrEndpointValidationResult.Invalid(
                "tone_ir_endpoint must include both '<slug>' and a non-empty subpath",
            )
        }
        val slug = remainder.substring(0, firstSlash)
        if (!VALID_SLUG_REGEX.matches(slug)) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains invalid plugin slug '$slug'")
        }

        val expected = expectedPluginSlug?.trim()?.lowercase()?.removePrefix("fdbase.")?.takeIf { it.isNotEmpty() }
        if (expected != null && slug != expected) {
            return ToneIrEndpointValidationResult.Invalid(
                "Cross-plugin tone_ir_endpoint rejected: path slug '$slug' does not match plugin '$expected'",
            )
        }

        val rawSubpath = remainder.substring(firstSlash + 1)
        val subpathSegments = rawSubpath.split('/')
        if (subpathSegments.isEmpty() || subpathSegments.any { it.isEmpty() || it == "." || it == ".." }) {
            return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains invalid subpath segments")
        }
        val decodedSubSegments = subpathSegments.map { rawSeg ->
            val decoded = strictPercentDecode(rawSeg)
                ?: return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains malformed segment encoding")
            if (decoded.isEmpty() || decoded == "." || decoded == ".." || decoded.contains('/') || decoded.contains('\\')) {
                return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains unsafe encoded path segment")
            }
            decoded
        }

        val parsedQuery = parseSafeQuery(rawQuery)
            ?: return ToneIrEndpointValidationResult.Invalid("tone_ir_endpoint contains malformed or unsafe query parameters")

        val normalizedSubpath = decodedSubSegments.joinToString("/")
        val normalizedPath = "$EXT_ROUTES_PREFIX$slug/$normalizedSubpath"
        val normalizedEndpoint = if (rawQuery.isNullOrEmpty()) normalizedPath else "$normalizedPath?$rawQuery"

        return ToneIrEndpointValidationResult.Valid(
            normalizedEndpoint = normalizedEndpoint,
            pluginSlug = slug,
            subpath = normalizedSubpath,
            queryParams = parsedQuery,
        )
    }

    private fun parseSafeQuery(rawQuery: String?): Map<String, String>? {
        if (rawQuery.isNullOrEmpty()) return emptyMap()
        if (rawQuery.any { it.code < 0x20 || it.code == 0x7F } || XSS_REGEX.containsMatchIn(rawQuery)) {
            return null
        }
        return runCatching {
            val map = linkedMapOf<String, String>()
            for (pair in rawQuery.split('&')) {
                if (pair.isEmpty()) continue
                val eqIdx = pair.indexOf('=')
                val rawKey = if (eqIdx >= 0) pair.substring(0, eqIdx) else pair
                val rawVal = if (eqIdx >= 0) pair.substring(eqIdx + 1) else ""
                val key = URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name())
                val value = URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name())
                if (key.isBlank() || XSS_REGEX.containsMatchIn(key) || XSS_REGEX.containsMatchIn(value)) {
                    return null
                }
                map[key] = value
            }
            map
        }.getOrNull()
    }

    private fun strictPercentDecode(input: String): String? {
        val bytes = ArrayList<Byte>(input.length)
        val utf8 = input.toByteArray(Charsets.UTF_8)
        var idx = 0
        while (idx < utf8.size) {
            val b = utf8[idx].toInt() and 0xFF
            if (b == 0x25) {
                if (idx + 2 >= utf8.size) return null
                val hi = hexNibble(utf8[idx + 1].toInt() and 0xFF) ?: return null
                val lo = hexNibble(utf8[idx + 2].toInt() and 0xFF) ?: return null
                bytes.add(((hi shl 4) or lo).toByte())
                idx += 3
            } else {
                bytes.add(b.toByte())
                idx += 1
            }
        }
        val decoded = String(bytes.toByteArray(), Charsets.UTF_8)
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

sealed interface ParsedToneActionTarget {
    data class OntologyAction(
        val uri: String,
        val namespace: String,
        val actionType: String,
    ) : ParsedToneActionTarget

    data class ExtensionProxyRoute(
        val endpoint: String,
        val pluginSlug: String,
        val subpath: String,
        val queryParams: Map<String, String> = emptyMap(),
    ) : ParsedToneActionTarget

    data class DeepLink(
        val uri: String,
    ) : ParsedToneActionTarget

    data class Invalid(
        val reason: String,
    ) : ParsedToneActionTarget
}

/**
 * Parses and validates interactive Tone IR action targets:
 * - `action://<namespace>/<actionType>` -> Host Ontology Action execution endpoint
 * - `/api/v1/ext/routes/<slug>/<subpath>` -> Control-plane authenticated extension proxy route
 * - `fdb://...` -> Native in-app deep link navigation
 */
object ToneActionUriParser {
    private val ONTOLOGY_ACTION_REGEX = Regex("^action://([a-z][a-z0-9_]{0,63})/([a-z][a-z0-9_]{0,63})$")

    fun parse(
        rawTarget: String?,
        expectedPluginSlug: String? = null,
    ): ParsedToneActionTarget {
        val raw = rawTarget?.trim()
        if (raw.isNullOrEmpty()) {
            return ParsedToneActionTarget.Invalid("Action URI is empty")
        }
        if (raw.startsWith("action://", ignoreCase = true)) {
            if (raw.contains("..")) {
                return ParsedToneActionTarget.Invalid("Action URI contains path traversal")
            }
            val match = ONTOLOGY_ACTION_REGEX.matchEntire(raw)
                ?: return ParsedToneActionTarget.Invalid("Invalid ontology action URI '$raw'")
            return ParsedToneActionTarget.OntologyAction(
                uri = raw,
                namespace = match.groupValues[1],
                actionType = match.groupValues[2],
            )
        }
        if (raw.startsWith("fdb://", ignoreCase = true)) {
            return if (FdbDeepLinkParser.parse(raw) != null) {
                ParsedToneActionTarget.DeepLink(raw)
            } else {
                ParsedToneActionTarget.Invalid("Unsupported fdb:// deep link '$raw'")
            }
        }
        if (raw.startsWith("/")) {
            return when (val checked = ToneIrEndpointValidator.validate(raw, expectedPluginSlug)) {
                is ToneIrEndpointValidationResult.Valid -> ParsedToneActionTarget.ExtensionProxyRoute(
                    endpoint = checked.normalizedEndpoint,
                    pluginSlug = checked.pluginSlug,
                    subpath = checked.subpath,
                    queryParams = checked.queryParams,
                )

                is ToneIrEndpointValidationResult.Invalid -> ParsedToneActionTarget.Invalid(checked.reason)
            }
        }
        return ParsedToneActionTarget.Invalid("Unsupported action target scheme")
    }
}

/**
 * Represents a dynamically installed external plugin discovered from `/api/v1/extensions/ui-manifest`.
 */
data class DynamicPluginEntry(
    val slug: String,
    val title: String,
    val titleZh: String? = null,
    val icon: String? = null,
    val primarySlot: UiManifestSlot,
    val slots: List<UiManifestSlot>,
    val order: Int = 0,
    val hasDynamicToneIr: Boolean = false,
    val hasEmbeddedToneIr: Boolean = false,
) {
    fun displayTitle(preferZh: Boolean = true): String =
        if (preferZh) {
            titleZh?.trim()?.takeIf { it.isNotEmpty() }
                ?: title.trim().ifEmpty { slug }
        } else {
            title.trim().ifEmpty { titleZh?.trim().orEmpty().ifEmpty { slug } }
        }
}

/**
 * Discovers installed external plugins from `ui-manifest` (`nav.workspace`, `view.route`, `resource.drawer`, etc.)
 * so Android automatically renders plugin entry points (e.g. `workspace-*`, `ext-pm`) and updates live
 * whenever plugins are installed or uninstalled.
 */
object InstalledPluginDiscovery {
    private val VALID_SLUG_REGEX = Regex("^[a-z][a-z0-9-]{0,63}$")
    private val INACTIVE_STATUSES = setOf("disabled", "stopped", "offline", "uninstalled", "error")
    private val LAUNCHABLE_SLOT_KINDS = setOf(
        "nav.workspace",
        "view.route",
        "hub.contextProvider",
        "resource.drawer",
    )
    private val SLOT_PRIORITY = mapOf(
        "nav.workspace" to 0,
        "view.route" to 1,
        "hub.contextProvider" to 2,
        "resource.drawer" to 3,
    )

    fun discover(manifest: UiManifest): List<DynamicPluginEntry> {
        val extStateBySlug = manifest.extensions.associateBy { it.slug.trim().lowercase() }

        fun isSlugActive(slug: String): Boolean {
            if (!VALID_SLUG_REGEX.matches(slug)) return false
            val ext = extStateBySlug[slug] ?: return true
            val st = ext.status?.trim()?.lowercase()
            return ext.enabled && (st == null || st !in INACTIVE_STATUSES)
        }

        val slotsBySlug = linkedMapOf<String, MutableList<UiManifestSlot>>()
        for (slot in manifest.slots) {
            val slug = slot.normalizedExtensionSlug()
            if (!isSlugActive(slug)) continue
            if (slot.slot !in LAUNCHABLE_SLOT_KINDS) continue

            // Respect explicit mobile exclusion only when fallback is HIDE and no valid tone_ir_endpoint exists.
            val tier = slot.effectiveRenderTier()
            val fallbackMode = slot.effectiveMobileFallback()?.mode
            val validToneEndpoint = slot.effectiveToneIrEndpoint()?.let {
                ToneIrEndpointValidator.validate(it, slug) is ToneIrEndpointValidationResult.Valid
            } == true
            val hasEmbeddedToneIr = slot.meta?.toneIr != null
            val platforms = slot.meta?.platforms.orEmpty().map { it.trim().lowercase() }
            val excludesMobile = platforms.isNotEmpty() && "mobile" !in platforms

            val renderable = when (tier) {
                "l1_block", "l1" -> {
                    if (excludesMobile) {
                        fallbackMode == MobileFallbackMode.SUMMARY_CARD ||
                            fallbackMode == MobileFallbackMode.LINK ||
                            fallbackMode == MobileFallbackMode.TONE_IR_COMPACT ||
                            validToneEndpoint
                    } else {
                        hasEmbeddedToneIr || validToneEndpoint
                    }
                }

                "trusted_esm", "l1_5_trusted_esm", "l2_iframe", "l3_iframe", "l2", "l3" -> {
                    fallbackMode == MobileFallbackMode.SUMMARY_CARD ||
                        fallbackMode == MobileFallbackMode.LINK ||
                        fallbackMode == MobileFallbackMode.TONE_IR_COMPACT ||
                        hasEmbeddedToneIr ||
                        validToneEndpoint
                }

                else -> false
            }
            if (!renderable) continue

            slotsBySlug.getOrPut(slug) { mutableListOf() }.add(slot)
        }

        return slotsBySlug.entries.map { (slug, rawSlots) ->
            val sortedSlots = rawSlots.sortedWith(
                compareBy<UiManifestSlot>(
                    { SLOT_PRIORITY[it.slot] ?: 99 },
                    { it.order },
                    { it.id },
                ),
            )
            val primary = sortedSlots.first()
            val hasDynamic = sortedSlots.any { s ->
                val ep = s.effectiveToneIrEndpoint()
                (ep != null && ToneIrEndpointValidator.validate(ep, slug) is ToneIrEndpointValidationResult.Valid) ||
                    s.effectiveMobileFallback()?.mode == MobileFallbackMode.TONE_IR_COMPACT
            }
            val hasEmbedded = sortedSlots.any { it.meta?.toneIr != null }
            DynamicPluginEntry(
                slug = slug,
                title = primary.title.trim().ifEmpty { slug },
                titleZh = primary.titleZh?.trim()?.takeIf { it.isNotEmpty() },
                icon = primary.icon,
                primarySlot = primary,
                slots = sortedSlots,
                order = sortedSlots.minOf { it.order },
                hasDynamicToneIr = hasDynamic,
                hasEmbeddedToneIr = hasEmbedded,
            )
        }.sortedWith(compareBy<DynamicPluginEntry>({ it.order }, { it.slug }))
    }
}

enum class ShellTabKind {
    HUB,
    APPROVALS,
    SPACES,
    SETTINGS,
}

/**
 * Controls bottom navigation visibility according to `org.mode` (`opc` vs `enterprise`):
 * - In personal mode (`org.mode == "opc"`) with zero pending approvals, hide the Approvals tab to eliminate noise;
 * - When pending approvals > 0 or in enterprise mode, display the Approvals tab automatically.
 */
object ShellNavigationPolicy {
    fun shouldShowApprovalsTab(
        orgMode: String?,
        pendingApprovalsCount: Int,
    ): Boolean {
        val isPersonalOpc = orgMode?.trim()?.equals(OrgSummary.ORG_MODE_OPC, ignoreCase = true) == true
        return !isPersonalOpc || pendingApprovalsCount > 0
    }

    fun visibleTabs(
        orgMode: String?,
        pendingApprovalsCount: Int,
    ): List<ShellTabKind> = buildList {
        add(ShellTabKind.HUB)
        if (shouldShowApprovalsTab(orgMode, pendingApprovalsCount)) {
            add(ShellTabKind.APPROVALS)
        }
        add(ShellTabKind.SPACES)
        add(ShellTabKind.SETTINGS)
    }
}
