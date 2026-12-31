package com.fdbase.mobile.core.toneir

import com.fdbase.mobile.core.model.MobileFallbackMode
import com.fdbase.mobile.core.model.MobileFallbackPolicy
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.ToneIrEndpointValidationResult
import com.fdbase.mobile.core.model.ToneIrEndpointValidator
import com.fdbase.mobile.core.model.ToneIrValidationResult
import com.fdbase.mobile.core.model.UiManifestSlot
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import java.net.URI
import java.util.Locale

sealed interface UiEntryUrlValidationResult {
    data class Valid(val normalizedUrl: String) : UiEntryUrlValidationResult
    data class Invalid(val reason: String) : UiEntryUrlValidationResult
}

sealed interface UiManifestSlotDecision {
    data class RenderNativeL1(
        val slot: UiManifestSlot,
        val document: ToneIrDocument,
    ) : UiManifestSlotDecision

    /**
     * Native L1 slot (`render_tier == "l1_block"`) backed by a validated dynamic `tone_ir_endpoint`
     * that fetches a live `tone.blocks/v1` document on demand (e.g. `ext-pm` `pm.milestones.timeline`).
     */
    data class RenderDynamicL1(
        val slot: UiManifestSlot,
        val toneIrEndpoint: String,
        val pluginSlug: String,
        val subpath: String,
        val queryParams: Map<String, String> = emptyMap(),
        val fallback: MobileFallbackPolicy? = null,
        val safeEntryUrl: String? = null,
    ) : UiManifestSlotDecision

    /**
     * Mobile-degraded summary card for `l2_iframe` / `l3_iframe` slots (`mobile_fallback == "summary_card"` or `"link"`).
     * When [toneIrEndpoint] is non-null (already allowlist-validated against the slot's own plugin slug),
     * clients fetch the live `tone.blocks/v1` payload first and fall back to this static card if offline/failed.
     */
    data class RenderSummaryCard(
        val slot: UiManifestSlot,
        val fallback: MobileFallbackPolicy,
        val safeEntryUrl: String?,
        val toneIrEndpoint: String? = null,
        val pluginSlug: String? = null,
        val subpath: String? = null,
        val queryParams: Map<String, String> = emptyMap(),
    ) : UiManifestSlotDecision

    data object HideSlot : UiManifestSlotDecision

    data class Rejected(val reason: String) : UiManifestSlotDecision
}

/**
 * Evaluates `/api/v1/extensions/ui-manifest` slot contributions for native mobile rendering
 * and graceful `platforms` / `mobile_fallback` / `tone_ir_endpoint` resolution (docs/TONE_UI_MOBILE_SPEC.md §4).
 */
object UiManifestMobileResolver {
    val STANDARD_UI_SLOTS: Set<String> = setOf(
        "nav.workspace",
        "nav.operations",
        "view.route",
        "space.rightPanel",
        "space.previewTab",
        "space.fileBadge",
        "space.fileAction",
        "resource.drawer",
        "hub.toolRenderer",
        "hub.contextProvider",
        "command.provider",
        "settings.opsSection",
        "desktop.widget",
    )

    /**
     * Canonical Tier 1.5 Trusted ESM in-table slots (`fdbase/fdbase:server/internal/ext/contract/schema.go`).
     */
    val TRUSTED_ESM_SLOTS: Set<String> = setOf(
        "table.fieldRenderer",
        "table.view",
        "table.recordSidebar",
        "table.dataSource",
    )

    private val slotJson = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        explicitNulls = false
    }

    fun validateToneIrEndpoint(
        toneIrEndpoint: String?,
        expectedPluginSlug: String? = null,
    ): ToneIrEndpointValidationResult =
        ToneIrEndpointValidator.validate(toneIrEndpoint, expectedPluginSlug)

    /**
     * Strictly isomorphic with upstream `server/pkg/extsdk/ui_url.go:ValidateUIEntryURL`:
     * - Character-by-character rejection of `<= 0x20`, `0x7F..0x9F`, `\`, and `%2e` / `%5c` / `%00`
     *   (zero `URLDecoder.decode` fallback bypass)
     * - Relative paths strictly restricted to `/apps/` or `/api/v1/ext/` prefix with zero `.` / `..` segments
     * - Absolute HTTPS URLs reject `userinfo@`, `.` / `..` segments (raw & decoded), and unlisted origins
     */
    fun validateUiEntryUrl(
        entryUrl: String?,
        allowedEntryOrigins: List<String> = emptyList(),
    ): UiEntryUrlValidationResult {
        if (entryUrl.isNullOrEmpty()) {
            return UiEntryUrlValidationResult.Invalid("entry_url is empty")
        }
        val raw = entryUrl
        val n = raw.length
        var queryOrFrag = -1

        for (i in 0 until n) {
            val ch = raw[i]
            val code = ch.code
            if (code <= 0x20 || code in 0x7F..0x9F || ch == '\\') {
                return UiEntryUrlValidationResult.Invalid(
                    "entry_url contains illegal whitespace, control character, or backslash",
                )
            }
            if (queryOrFrag < 0 && (ch == '?' || ch == '#')) {
                queryOrFrag = i
            }
            if (ch == '%' && i + 2 < n) {
                val b1 = raw[i + 1].lowercaseChar()
                val b2 = raw[i + 2].lowercaseChar()
                if ((b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (b1 == '0' && b2 == '0')) {
                    return UiEntryUrlValidationResult.Invalid(
                        "entry_url contains forbidden percent-encoded traversal or null sequence",
                    )
                }
            }
        }

        if (DefaultToneIrValidator.containsXssVector(raw)) {
            return UiEntryUrlValidationResult.Invalid("entry_url contains XSS payload")
        }

        // Same-origin relative path: strictly restricted to /apps/ or /api/v1/ext/
        if (raw[0] == '/') {
            if (n >= 2 && raw[1] == '/') {
                return UiEntryUrlValidationResult.Invalid("Protocol-relative entry_url '//' is forbidden")
            }
            val pathPart = if (queryOrFrag >= 0) raw.substring(0, queryOrFrag) else raw
            if (!pathPart.startsWith("/apps/") && !pathPart.startsWith("/api/v1/ext/")) {
                return UiEntryUrlValidationResult.Invalid(
                    "Relative entry_url must start with '/apps/' or '/api/v1/ext/'",
                )
            }
            if (hasDotPathSegment(pathPart)) {
                return UiEntryUrlValidationResult.Invalid("entry_url must not contain '.' or '..' path segments")
            }
            return UiEntryUrlValidationResult.Valid(raw)
        }

        // Absolute HTTPS URL requires explicit allowedEntryOrigins
        if (allowedEntryOrigins.isEmpty()) {
            return UiEntryUrlValidationResult.Invalid("External entry_url rejected because allowed_entry_origins is empty")
        }

        val uri = runCatching { URI(raw) }.getOrNull()
            ?: return UiEntryUrlValidationResult.Invalid("entry_url is not a valid URI")
        if (!uri.scheme.equals("https", ignoreCase = true) || uri.host.isNullOrBlank()) {
            return UiEntryUrlValidationResult.Invalid("Absolute entry_url must use https with a valid host")
        }
        if (uri.rawUserInfo != null || uri.userInfo != null || rawAuthorityContainsAt(raw)) {
            return UiEntryUrlValidationResult.Invalid("entry_url must not contain userinfo '@'")
        }
        if (hasDotPathSegment(uri.path.orEmpty()) ||
            hasDotPathSegment(uri.rawPath.orEmpty()) ||
            hasDotPathSegment(rawUrlPathPart(raw))
        ) {
            return UiEntryUrlValidationResult.Invalid("entry_url must not contain '.' or '..' path segments")
        }

        val normalizedOrigin = normalizeHttpsOrigin(uri)
            ?: return UiEntryUrlValidationResult.Invalid("Unable to normalize entry_url origin")
        val normalizedAllowed = allowedEntryOrigins.mapNotNull { candidate ->
            normalizeAllowedHttpsOrigin(candidate)
        }.toSet()

        if (normalizedOrigin !in normalizedAllowed) {
            return UiEntryUrlValidationResult.Invalid(
                "entry_url origin '$normalizedOrigin' is not in allowed_entry_origins",
            )
        }

        return UiEntryUrlValidationResult.Valid(raw)
    }

    /**
     * Resolves a raw [JsonElement] slot contribution, validating any embedded `meta.tone_ir`
     * via [DefaultToneIrValidator.validateJsonElement] so raw keys/depth/XSS are never bypassed.
     */
    fun resolveFromJsonElement(
        slotElement: JsonElement,
        allowedEntryOrigins: List<String> = emptyList(),
        validator: ToneIrValidator = DefaultToneIrValidator,
    ): UiManifestSlotDecision {
        val slotObj = slotElement as? JsonObject
            ?: return UiManifestSlotDecision.Rejected("UI manifest slot contribution must be a JSON object")
        val slot = runCatching { slotJson.decodeFromJsonElement<UiManifestSlot>(slotObj) }.getOrElse {
            return UiManifestSlotDecision.Rejected("Unable to decode UI manifest slot contribution")
        }
        val rawToneIr = (slotObj["meta"] as? JsonObject)?.get("tone_ir")
            ?: (slotObj["props"] as? JsonObject)?.get("tone_ir")
        return resolve(
            slot = slot,
            allowedEntryOrigins = allowedEntryOrigins,
            validator = validator,
            rawToneIrElement = rawToneIr,
        )
    }

    fun resolve(
        slot: UiManifestSlot,
        allowedEntryOrigins: List<String> = emptyList(),
        validator: ToneIrValidator = DefaultToneIrValidator,
        rawToneIrElement: JsonElement? = null,
    ): UiManifestSlotDecision {
        val rawTier = slot.effectiveRenderTier()
        val normalizedMode = slot.effectiveRenderMode()
        val normalizedTier = if (rawTier == "l1_block" && normalizedMode == "trusted_esm" && slot.meta?.toneIr == null) {
            "trusted_esm"
        } else {
            rawTier
        }
        val isTrustedEsmTier = normalizedTier == "trusted_esm" || normalizedTier == "l1_5_trusted_esm"
        val isAllowedSlot = slot.slot in STANDARD_UI_SLOTS || (isTrustedEsmTier && slot.slot in TRUSTED_ESM_SLOTS)
        if (!isAllowedSlot) {
            return UiManifestSlotDecision.Rejected("Non-standard UI manifest slot '${slot.slot}'")
        }

        val platforms = slot.effectivePlatforms().map { it.trim().lowercase(Locale.ROOT) }
        val explicitlyExcludesMobile = platforms.isNotEmpty() && "mobile" !in platforms
        val fallback = slot.effectiveMobileFallback()
        val rawEntryUrl = slot.effectiveEntryUrl()
        val rawToneIrEndpoint = slot.effectiveToneIrEndpoint()
        val expectedSlug = slot.normalizedExtensionSlug().takeIf { it.isNotEmpty() }

        // 13th standard UI slot (`desktop.widget`): accepted without rejection error logs;
        // rendered on mobile ONLY when `"mobile"` is included in `platforms` AND
        // `render_tier == "l1_block"`, otherwise gracefully skipped via `HideSlot`.
        if (slot.slot == "desktop.widget") {
            val includesMobile = "mobile" in platforms
            val isL1Block = normalizedTier == "l1_block" || normalizedTier == "l1"
            if (!includesMobile || !isL1Block) {
                return UiManifestSlotDecision.HideSlot
            }
            validateEmbeddedToneIr(slot, validator, rawToneIrElement)?.let { return it }
            if (rawToneIrEndpoint != null) {
                return when (val endpointCheck = validateToneIrEndpoint(rawToneIrEndpoint, expectedSlug)) {
                    is ToneIrEndpointValidationResult.Valid -> UiManifestSlotDecision.RenderDynamicL1(
                        slot = slot,
                        toneIrEndpoint = endpointCheck.normalizedEndpoint,
                        pluginSlug = endpointCheck.pluginSlug,
                        subpath = endpointCheck.subpath,
                        queryParams = endpointCheck.queryParams,
                        fallback = fallback,
                        safeEntryUrl = null,
                    )

                    is ToneIrEndpointValidationResult.Invalid -> UiManifestSlotDecision.Rejected(
                        "Invalid tone_ir_endpoint in desktop.widget slot '${slot.id}': ${endpointCheck.reason}",
                    )
                }
            }
            return UiManifestSlotDecision.HideSlot
        }

        return when (normalizedTier) {
            "l1_block", "l1" -> {
                if (explicitlyExcludesMobile) {
                    val safeEntryUrl = validateOptionalEntryUrl(rawEntryUrl, allowedEntryOrigins)
                        ?: return UiManifestSlotDecision.Rejected("Unsafe entry_url in excluded mobile L1 slot '${slot.id}'")
                    if (fallback?.mode == MobileFallbackMode.TONE_IR_COMPACT && rawToneIrEndpoint != null) {
                        val endpointCheck = validateToneIrEndpoint(rawToneIrEndpoint, expectedSlug)
                        if (endpointCheck is ToneIrEndpointValidationResult.Invalid) {
                            return UiManifestSlotDecision.Rejected(
                                "Invalid tone_ir_endpoint in slot '${slot.id}': ${endpointCheck.reason}",
                            )
                        }
                    }
                    val validEndpoint = validateOptionalToneIrEndpointForFallback(rawToneIrEndpoint, expectedSlug)
                    return fallbackDecision(
                        slot = slot,
                        fallback = fallback,
                        safeEntryUrl = safeEntryUrl.value,
                        validEndpoint = validEndpoint,
                        validator = validator,
                        rawToneIrElement = rawToneIrElement,
                    )
                }

                // Prefer raw JsonElement validation when provided, else validate embedded typed Tone IR.
                validateEmbeddedToneIr(slot, validator, rawToneIrElement)?.let { return it }

                if (rawToneIrEndpoint != null) {
                    return when (val endpointCheck = validateToneIrEndpoint(rawToneIrEndpoint, expectedSlug)) {
                        is ToneIrEndpointValidationResult.Valid -> {
                            val safeEntryUrl = if (rawEntryUrl != null) {
                                when (val entryCheck = validateUiEntryUrl(rawEntryUrl, allowedEntryOrigins)) {
                                    is UiEntryUrlValidationResult.Valid -> entryCheck.normalizedUrl
                                    is UiEntryUrlValidationResult.Invalid -> null
                                }
                            } else {
                                null
                            }
                            UiManifestSlotDecision.RenderDynamicL1(
                                slot = slot,
                                toneIrEndpoint = endpointCheck.normalizedEndpoint,
                                pluginSlug = endpointCheck.pluginSlug,
                                subpath = endpointCheck.subpath,
                                queryParams = endpointCheck.queryParams,
                                fallback = fallback,
                                safeEntryUrl = safeEntryUrl,
                            )
                        }

                        is ToneIrEndpointValidationResult.Invalid -> UiManifestSlotDecision.Rejected(
                            "Invalid tone_ir_endpoint in L1 slot '${slot.id}': ${endpointCheck.reason}",
                        )
                    }
                }

                UiManifestSlotDecision.Rejected("L1 slot '${slot.id}' is missing meta.tone_ir and tone_ir_endpoint")
            }

            "trusted_esm", "l1_5_trusted_esm" -> {
                val safeEntryUrl = if (rawEntryUrl != null) {
                    when (val urlCheck = validateUiEntryUrl(rawEntryUrl, allowedEntryOrigins)) {
                        is UiEntryUrlValidationResult.Valid -> urlCheck.normalizedUrl
                        is UiEntryUrlValidationResult.Invalid -> {
                            return UiManifestSlotDecision.Rejected(urlCheck.reason)
                        }
                    }
                } else {
                    null
                }
                val validEndpoint = if (rawToneIrEndpoint != null) {
                    when (val endpointCheck = validateToneIrEndpoint(rawToneIrEndpoint, expectedSlug)) {
                        is ToneIrEndpointValidationResult.Valid -> endpointCheck
                        is ToneIrEndpointValidationResult.Invalid -> {
                            return UiManifestSlotDecision.Rejected(
                                "Invalid tone_ir_endpoint in trusted_esm slot '${slot.id}': ${endpointCheck.reason}",
                            )
                        }
                    }
                } else {
                    null
                }
                // Pure-native Android NEVER executes browser ESM bundles; route to native Tone IR
                // (`tone_ir_compact` / `tone_ir_endpoint` / embedded `meta.tone_ir`) or summary card.
                if (fallback == null) {
                    if (validEndpoint != null) {
                        return UiManifestSlotDecision.RenderDynamicL1(
                            slot = slot,
                            toneIrEndpoint = validEndpoint.normalizedEndpoint,
                            pluginSlug = validEndpoint.pluginSlug,
                            subpath = validEndpoint.subpath,
                            queryParams = validEndpoint.queryParams,
                            fallback = MobileFallbackPolicy(mode = MobileFallbackMode.TONE_IR_COMPACT),
                            safeEntryUrl = safeEntryUrl,
                        )
                    }
                    validateEmbeddedToneIr(slot, validator, rawToneIrElement)?.let { return it }
                }
                fallbackDecision(
                    slot = slot,
                    fallback = fallback,
                    safeEntryUrl = safeEntryUrl,
                    validEndpoint = validEndpoint,
                    validator = validator,
                    rawToneIrElement = rawToneIrElement,
                )
            }

            "l2_iframe", "l3_iframe", "l2", "l3" -> {
                val safeEntryUrl = if (rawEntryUrl != null) {
                    when (val urlCheck = validateUiEntryUrl(rawEntryUrl, allowedEntryOrigins)) {
                        is UiEntryUrlValidationResult.Valid -> urlCheck.normalizedUrl
                        is UiEntryUrlValidationResult.Invalid -> {
                            if (fallback?.mode == MobileFallbackMode.SUMMARY_CARD &&
                                isBenignUnlistedRelativePath(rawEntryUrl)
                            ) {
                                // Fail-closed on the entry_url (stripped to null so it can never be opened),
                                // while still degrading desktop-only slots to a read-only summary card.
                                null
                            } else {
                                return UiManifestSlotDecision.Rejected(urlCheck.reason)
                            }
                        }
                    }
                } else {
                    null
                }
                if (fallback?.mode == MobileFallbackMode.TONE_IR_COMPACT && rawToneIrEndpoint != null) {
                    val endpointCheck = validateToneIrEndpoint(rawToneIrEndpoint, expectedSlug)
                    if (endpointCheck is ToneIrEndpointValidationResult.Invalid) {
                        return UiManifestSlotDecision.Rejected(
                            "Invalid tone_ir_endpoint in slot '${slot.id}': ${endpointCheck.reason}",
                        )
                    }
                }
                // Fail-closed: strip any invalid/cross-plugin tone_ir_endpoint on L2/L3 summary_card fallback slots.
                val validEndpoint = validateOptionalToneIrEndpointForFallback(rawToneIrEndpoint, expectedSlug)
                // Mobile NEVER embeds arbitrary L2/L3 iframes in WebView; degrades cleanly via mobile_fallback + optional live Tone IR.
                fallbackDecision(
                    slot = slot,
                    fallback = fallback,
                    safeEntryUrl = safeEntryUrl,
                    validEndpoint = validEndpoint,
                    validator = validator,
                    rawToneIrElement = rawToneIrElement,
                )
            }

            else -> UiManifestSlotDecision.Rejected("Unsupported render_tier '$normalizedTier'")
        }
    }

    private fun validateEmbeddedToneIr(
        slot: UiManifestSlot,
        validator: ToneIrValidator,
        rawToneIrElement: JsonElement?,
    ): UiManifestSlotDecision? {
        // Prefer raw JsonElement validation when provided so raw object keys / depth / NaN are checked.
        if (rawToneIrElement != null) {
            return when (val rawParsed = DefaultToneIrValidator.parseAndValidateElement(rawToneIrElement)) {
                is ToneIrParseResult.Valid -> {
                    val doc = rawParsed.document
                    if (validator !== DefaultToneIrValidator) {
                        when (val customResult = validator.validate(doc)) {
                            is ToneIrValidationResult.Valid -> UiManifestSlotDecision.RenderNativeL1(
                                slot = slot,
                                document = doc,
                            )

                            is ToneIrValidationResult.Invalid -> UiManifestSlotDecision.Rejected(
                                "Invalid Tone IR in slot '${slot.id}': ${customResult.issues.firstOrNull()?.code ?: "validation_failed"}",
                            )
                        }
                    } else {
                        UiManifestSlotDecision.RenderNativeL1(
                            slot = slot,
                            document = doc,
                        )
                    }
                }

                is ToneIrParseResult.Invalid -> UiManifestSlotDecision.Rejected(
                    "Invalid Tone IR in slot '${slot.id}': ${rawParsed.validation.issues.firstOrNull()?.code ?: "validation_failed"}",
                )
            }
        }

        val embeddedDoc = slot.effectiveToneIr() ?: return null
        return when (val result = validator.validate(embeddedDoc)) {
            is ToneIrValidationResult.Valid -> UiManifestSlotDecision.RenderNativeL1(
                slot = slot,
                document = embeddedDoc,
            )

            is ToneIrValidationResult.Invalid -> UiManifestSlotDecision.Rejected(
                "Invalid Tone IR in slot '${slot.id}': ${result.issues.firstOrNull()?.code ?: "validation_failed"}",
            )
        }
    }

    private data class OptionalUrl(val value: String?)

    private fun validateOptionalEntryUrl(
        rawEntryUrl: String?,
        allowedEntryOrigins: List<String>,
    ): OptionalUrl? {
        if (rawEntryUrl == null) return OptionalUrl(null)
        return when (val check = validateUiEntryUrl(rawEntryUrl, allowedEntryOrigins)) {
            is UiEntryUrlValidationResult.Valid -> OptionalUrl(check.normalizedUrl)
            is UiEntryUrlValidationResult.Invalid -> null
        }
    }

    private fun validateOptionalToneIrEndpointForFallback(
        rawToneIrEndpoint: String?,
        expectedSlug: String?,
    ): ToneIrEndpointValidationResult.Valid? {
        if (rawToneIrEndpoint == null) return null
        return validateToneIrEndpoint(rawToneIrEndpoint, expectedSlug) as? ToneIrEndpointValidationResult.Valid
    }

    private fun fallbackDecision(
        slot: UiManifestSlot,
        fallback: MobileFallbackPolicy?,
        safeEntryUrl: String?,
        validEndpoint: ToneIrEndpointValidationResult.Valid?,
        validator: ToneIrValidator,
        rawToneIrElement: JsonElement? = null,
    ): UiManifestSlotDecision {
        return when (fallback?.mode) {
            MobileFallbackMode.TONE_IR_COMPACT -> {
                if (validEndpoint != null) {
                    return UiManifestSlotDecision.RenderDynamicL1(
                        slot = slot,
                        toneIrEndpoint = validEndpoint.normalizedEndpoint,
                        pluginSlug = validEndpoint.pluginSlug,
                        subpath = validEndpoint.subpath,
                        queryParams = validEndpoint.queryParams,
                        fallback = fallback,
                        safeEntryUrl = safeEntryUrl,
                    )
                }
                validateEmbeddedToneIr(slot, validator, rawToneIrElement)?.let { return it }
                val defaultCompact = slot.defaultCompactToneIrEndpoint()
                val expectedSlug = slot.normalizedExtensionSlug().takeIf { it.isNotEmpty() }
                val compactCheck = defaultCompact?.let { validateToneIrEndpoint(it, expectedSlug) }
                if (compactCheck is ToneIrEndpointValidationResult.Valid) {
                    return UiManifestSlotDecision.RenderDynamicL1(
                        slot = slot,
                        toneIrEndpoint = compactCheck.normalizedEndpoint,
                        pluginSlug = compactCheck.pluginSlug,
                        subpath = compactCheck.subpath,
                        queryParams = compactCheck.queryParams,
                        fallback = fallback,
                        safeEntryUrl = safeEntryUrl,
                    )
                }
                UiManifestSlotDecision.RenderSummaryCard(
                    slot = slot,
                    fallback = fallback,
                    safeEntryUrl = safeEntryUrl,
                )
            }

            MobileFallbackMode.SUMMARY_CARD,
            MobileFallbackMode.LINK,
            -> UiManifestSlotDecision.RenderSummaryCard(
                slot = slot,
                fallback = fallback,
                safeEntryUrl = safeEntryUrl,
                toneIrEndpoint = validEndpoint?.normalizedEndpoint,
                pluginSlug = validEndpoint?.pluginSlug,
                subpath = validEndpoint?.subpath,
                queryParams = validEndpoint?.queryParams.orEmpty(),
            )

            MobileFallbackMode.HIDE, null -> UiManifestSlotDecision.HideSlot
        }
    }

    private fun isBenignUnlistedRelativePath(raw: String): Boolean {
        if (raw.isEmpty() || raw[0] != '/' || (raw.length >= 2 && raw[1] == '/')) return false
        var queryOrFrag = -1
        for (i in raw.indices) {
            val ch = raw[i]
            val code = ch.code
            if (code <= 0x20 || code in 0x7F..0x9F || ch == '\\') return false
            if (queryOrFrag < 0 && (ch == '?' || ch == '#')) {
                queryOrFrag = i
            }
            if (ch == '%' && i + 2 < raw.length) {
                val b1 = raw[i + 1].lowercaseChar()
                val b2 = raw[i + 2].lowercaseChar()
                if ((b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (b1 == '0' && b2 == '0')) {
                    return false
                }
            }
        }
        if (DefaultToneIrValidator.containsXssVector(raw)) return false
        val pathPart = if (queryOrFrag >= 0) raw.substring(0, queryOrFrag) else raw
        return !hasDotPathSegment(pathPart)
    }

    private fun rawUrlPathPart(raw: String): String {
        val schemeIdx = raw.indexOf("://")
        if (schemeIdx < 0) return ""
        val afterScheme = raw.substring(schemeIdx + 3)
            .substringBefore('?')
            .substringBefore('#')
        val slashIdx = afterScheme.indexOf('/')
        return if (slashIdx < 0) "" else afterScheme.substring(slashIdx)
    }

    private fun rawAuthorityContainsAt(raw: String): Boolean {
        val schemeIdx = raw.indexOf("://")
        if (schemeIdx < 0) return false
        val afterScheme = raw.substring(schemeIdx + 3)
        val authority = afterScheme
            .substringBefore('/')
            .substringBefore('?')
            .substringBefore('#')
        return '@' in authority
    }

    private fun hasDotPathSegment(pathPart: String): Boolean {
        if (pathPart.isEmpty()) return false
        var start = 0
        val len = pathPart.length
        while (start <= len) {
            val slash = pathPart.indexOf('/', start)
            val end = if (slash < 0) len else slash
            val segLen = end - start
            if (segLen == 1 && pathPart[start] == '.') return true
            if (segLen == 2 && pathPart[start] == '.' && pathPart[start + 1] == '.') return true
            if (slash < 0) break
            start = slash + 1
        }
        return false
    }

    private fun normalizeAllowedHttpsOrigin(candidate: String): String? {
        val trimmed = candidate.trim()
        if (trimmed.isEmpty() || rawAuthorityContainsAt(trimmed)) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        if (uri.rawUserInfo != null || uri.userInfo != null) return null
        return normalizeHttpsOrigin(uri)
    }

    private fun normalizeHttpsOrigin(uri: URI): String? {
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        if (uri.rawUserInfo != null || uri.userInfo != null) return null
        val host = uri.host?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() } ?: return null
        val port = uri.port
        return if (port == -1 || port == 443) {
            "https://$host"
        } else {
            "https://$host:$port"
        }
    }
}
