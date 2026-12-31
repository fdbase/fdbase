package com.fdbase.mobile.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonPrimitive

@Serializable
enum class MobileFallbackMode {
    @SerialName("hide")
    HIDE,

    @SerialName("summary_card")
    SUMMARY_CARD,

    @SerialName("link")
    LINK,

    @SerialName("tone_ir_compact")
    TONE_IR_COMPACT,
}

@Serializable(with = MobileFallbackPolicySerializer::class)
data class MobileFallbackPolicy(
    val mode: MobileFallbackMode = MobileFallbackMode.HIDE,
    @SerialName("title_zh")
    val titleZh: String? = null,
    @SerialName("title_en")
    val titleEn: String? = null,
    @SerialName("hint_zh")
    val hintZh: String? = null,
    @SerialName("hint_en")
    val hintEn: String? = null,
    @SerialName("action_label_zh")
    val actionLabelZh: String? = null,
    @SerialName("action_label_en")
    val actionLabelEn: String? = null,
)

/**
 * Decodes `mobile_fallback` in both canonical structured object form
 * (`{"mode":"summary_card","title_zh":...}`) and shorthand string form
 * (`"summary_card"` / `"link"` / `"hidden"` / `"hide"`), symmetric with iOS `SlotDegrader`.
 */
object MobileFallbackPolicySerializer : KSerializer<MobileFallbackPolicy> {
    @Serializable
    private data class PolicySurrogate(
        val mode: String? = null,
        @SerialName("title_zh")
        val titleZh: String? = null,
        @SerialName("title_en")
        val titleEn: String? = null,
        @SerialName("hint_zh")
        val hintZh: String? = null,
        @SerialName("hint_en")
        val hintEn: String? = null,
        @SerialName("action_label_zh")
        val actionLabelZh: String? = null,
        @SerialName("action_label_en")
        val actionLabelEn: String? = null,
    )

    override val descriptor: SerialDescriptor = PolicySurrogate.serializer().descriptor

    private fun parseMode(raw: String?): MobileFallbackMode = when (raw?.trim()?.lowercase()) {
        "summary_card" -> MobileFallbackMode.SUMMARY_CARD
        "link" -> MobileFallbackMode.LINK
        "tone_ir_compact", "tone_ir" -> MobileFallbackMode.TONE_IR_COMPACT
        "hide", "hidden", null, "" -> MobileFallbackMode.HIDE
        else -> MobileFallbackMode.HIDE
    }

    private fun formatMode(mode: MobileFallbackMode): String = when (mode) {
        MobileFallbackMode.HIDE -> "hide"
        MobileFallbackMode.SUMMARY_CARD -> "summary_card"
        MobileFallbackMode.LINK -> "link"
        MobileFallbackMode.TONE_IR_COMPACT -> "tone_ir_compact"
    }

    override fun serialize(encoder: Encoder, value: MobileFallbackPolicy) {
        PolicySurrogate.serializer().serialize(
            encoder,
            PolicySurrogate(
                mode = formatMode(value.mode),
                titleZh = value.titleZh,
                titleEn = value.titleEn,
                hintZh = value.hintZh,
                hintEn = value.hintEn,
                actionLabelZh = value.actionLabelZh,
                actionLabelEn = value.actionLabelEn,
            ),
        )
    }

    override fun deserialize(decoder: Decoder): MobileFallbackPolicy {
        if (decoder is JsonDecoder) {
            val element = decoder.decodeJsonElement()
            if (element is JsonPrimitive && element.isString) {
                return MobileFallbackPolicy(mode = parseMode(element.content))
            }
            val parsed = decoder.json.decodeFromJsonElement(PolicySurrogate.serializer(), element)
            return MobileFallbackPolicy(
                mode = parseMode(parsed.mode),
                titleZh = parsed.titleZh,
                titleEn = parsed.titleEn,
                hintZh = parsed.hintZh,
                hintEn = parsed.hintEn,
                actionLabelZh = parsed.actionLabelZh,
                actionLabelEn = parsed.actionLabelEn,
            )
        }
        val parsed = PolicySurrogate.serializer().deserialize(decoder)
        return MobileFallbackPolicy(
            mode = parseMode(parsed.mode),
            titleZh = parsed.titleZh,
            titleEn = parsed.titleEn,
            hintZh = parsed.hintZh,
            hintEn = parsed.hintEn,
            actionLabelZh = parsed.actionLabelZh,
            actionLabelEn = parsed.actionLabelEn,
        )
    }
}

@Serializable
data class UiManifestSlotMeta(
    val platforms: List<String> = emptyList(),
    @SerialName("mobile_fallback")
    val mobileFallback: MobileFallbackPolicy? = null,
    @SerialName("tone_ir")
    val toneIr: ToneIrDocument? = null,
    @SerialName("tone_ir_endpoint")
    val toneIrEndpoint: String? = null,
    @SerialName("render_tier")
    val renderTier: String? = null,
    @SerialName("render_mode")
    val renderMode: String? = null,
    val entry: String? = null,
    @SerialName("entry_url")
    val entryUrl: String? = null,
)

@Serializable
data class UiManifestExtension(
    val slug: String,
    val enabled: Boolean = true,
    val status: String? = null,
    val capabilities: List<String> = emptyList(),
)

@Serializable
data class UiManifestSlot(
    val id: String,
    val slot: String,
    val extension: String,
    val title: String,
    @SerialName("title_zh")
    val titleZh: String? = null,
    val icon: String? = null,
    val path: String? = null,
    @SerialName("uri_pattern")
    val uriPattern: String? = null,
    @SerialName("nav_key")
    val navKey: String? = null,
    val order: Int = 0,
    val capability: String? = null,
    @SerialName("render_tier")
    val renderTier: String? = null,
    @SerialName("render_mode")
    val renderMode: String? = null,
    @SerialName("entry_url")
    val entryUrl: String? = null,
    val entry: String? = null,
    @SerialName("tone_ir_endpoint")
    val toneIrEndpoint: String? = null,
    @SerialName("mobile_fallback")
    val mobileFallback: MobileFallbackPolicy? = null,
    val platforms: List<String> = emptyList(),
    val meta: UiManifestSlotMeta? = null,
    val props: UiManifestSlotMeta? = null,
) {
    /**
     * Resolves the slot's candidate entry URL across top-level `entry_url`/`entry`, `meta`, and `props`.
     */
    fun effectiveEntryUrl(): String? =
        entryUrl?.trim()?.takeIf { it.isNotEmpty() }
            ?: entry?.trim()?.takeIf { it.isNotEmpty() }
            ?: meta?.entryUrl?.trim()?.takeIf { it.isNotEmpty() }
            ?: meta?.entry?.trim()?.takeIf { it.isNotEmpty() }
            ?: props?.entryUrl?.trim()?.takeIf { it.isNotEmpty() }
            ?: props?.entry?.trim()?.takeIf { it.isNotEmpty() }

    /**
     * Resolves the slot's candidate `tone_ir_endpoint` across `meta`, `props`, and top-level fields.
     */
    fun effectiveToneIrEndpoint(): String? =
        meta?.toneIrEndpoint?.trim()?.takeIf { it.isNotEmpty() }
            ?: props?.toneIrEndpoint?.trim()?.takeIf { it.isNotEmpty() }
            ?: toneIrEndpoint?.trim()?.takeIf { it.isNotEmpty() }

    /**
     * Resolves the slot's `mobile_fallback` policy across `meta`, `props`, and top-level fields.
     */
    fun effectiveMobileFallback(): MobileFallbackPolicy? =
        meta?.mobileFallback ?: props?.mobileFallback ?: mobileFallback

    /**
     * Resolves the slot's declared target platforms across `meta`, `props`, and top-level fields.
     */
    fun effectivePlatforms(): List<String> =
        when {
            meta != null && meta.platforms.isNotEmpty() -> meta.platforms
            props != null && props.platforms.isNotEmpty() -> props.platforms
            else -> platforms
        }

    /**
     * Resolves the slot's embedded Tone IR document across `meta` and `props`.
     */
    fun effectiveToneIr(): ToneIrDocument? = meta?.toneIr ?: props?.toneIr

    /**
     * Resolves the declared `render_mode` across top-level, `meta`, and `props`.
     */
    fun effectiveRenderMode(): String? =
        renderMode?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            ?: meta?.renderMode?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            ?: props?.renderMode?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

    /**
     * Normalizes `extension` (e.g. `"fdbase.plugin-tables-pro"` or `"plugin-tables-pro"`)
     * to its canonical plugin slug for route scoping and UI display.
     */
    fun normalizedExtensionSlug(): String = normalizeExtensionSlug(extension)

    /**
     * Canonical compact mobile Tone IR summary endpoint derived from [normalizedExtensionSlug]
     * when a slot requests `mobile_fallback == "tone_ir_compact"` without an explicit `tone_ir_endpoint`.
     */
    fun defaultCompactToneIrEndpoint(): String? {
        val slug = normalizedExtensionSlug()
        if (slug.isEmpty()) return null
        return "/api/v1/ext/routes/$slug/mobile/summary"
    }

    /**
     * Derives the canonical `render_tier` when omitted on the wire:
     * 1. Explicit `render_tier` (top-level or `meta.render_tier`) wins;
     * 2. Otherwise `render_mode == "trusted_esm"` derives `"trusted_esm"`;
     * 3. Otherwise `render_mode == "iframe"` derives `"l2_iframe"`;
     * 4. Otherwise a `/api/v1/ext/trusted-esm/...` entry without embedded `meta.tone_ir` derives `"trusted_esm"`;
     * 5. Otherwise an `/apps/...` entry without embedded `meta.tone_ir` derives `"l2_iframe"`;
     * 6. Otherwise defaults to `"l1_block"`.
     */
    fun effectiveRenderTier(): String {
        val explicit = renderTier?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            ?: meta?.renderTier?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            ?: props?.renderTier?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        if (explicit != null) return explicit

        val mode = effectiveRenderMode()
        if (mode == "trusted_esm") {
            return "trusted_esm"
        }
        if (mode == "iframe") {
            return "l2_iframe"
        }
        val entryCandidate = effectiveEntryUrl()?.lowercase()
        if (entryCandidate != null && effectiveToneIr() == null) {
            if (entryCandidate.startsWith("/api/v1/ext/trusted-esm/")) {
                return "trusted_esm"
            }
            if (entryCandidate.startsWith("/apps/")) {
                return "l2_iframe"
            }
        }
        return "l1_block"
    }

    companion object {
        fun normalizeExtensionSlug(raw: String): String {
            val trimmed = raw.trim().lowercase()
            return if (trimmed.startsWith("fdbase.")) {
                trimmed.removePrefix("fdbase.")
            } else {
                trimmed
            }
        }
    }

    /**
     * Display title preferring Chinese localization when available.
     */
    fun displayTitle(preferZh: Boolean = true): String =
        if (preferZh) {
            titleZh?.trim()?.takeIf { it.isNotEmpty() }
                ?: title.trim().ifEmpty { extension }
        } else {
            title.trim().ifEmpty { titleZh?.trim().orEmpty().ifEmpty { extension } }
        }
}

@Serializable
data class UiManifestTrustedEsmPlugin(
    @SerialName("plugin_id")
    val pluginId: String,
    val version: String = "",
    val sha256: String = "",
    val entry: String = "",
    @SerialName("entry_url")
    val entryUrl: String = "",
    val slots: List<String> = emptyList(),
    @SerialName("sdk_version")
    val sdkVersion: String = "",
    @SerialName("mobile_fallback")
    val mobileFallback: MobileFallbackPolicy? = null,
    @SerialName("official_signed")
    val officialSigned: Boolean = false,
    @SerialName("render_mode")
    val renderMode: String = "trusted_esm",
)

@Serializable
data class UiManifest(
    val version: Long? = null,
    val profile: String? = null,
    val etag: String? = null,
    val capabilities: Map<String, Boolean> = emptyMap(),
    val extensions: List<UiManifestExtension> = emptyList(),
    val slots: List<UiManifestSlot> = emptyList(),
    @SerialName("trusted_esm")
    val trustedEsm: List<UiManifestTrustedEsmPlugin> = emptyList(),
    @SerialName("allowed_entry_origins")
    val allowedEntryOrigins: List<String> = emptyList(),
)

data class HubChatCapability(
    val installed: Boolean,
    val pluginSlug: String? = null,
)

/**
 * Discovers optional workspace plugin capabilities (such as `workspace-hub-chat`)
 * from `/api/v1/extensions/ui-manifest` and `/api/v1/shell/bootstrap` so mobile clients
 * route strictly via `/api/v1/ext/routes/<slug>/<subpath>` and gracefully degrade when absent.
 */
object WorkspaceCapabilityDiscovery {
    const val HUB_CHAT_PLUGIN_SLUG = "workspace-hub-chat"
    const val HUB_CHAT_CAPABILITY_ID = "cap.workspace.hub-chat/v1"

    private val VALID_PLUGIN_SLUG_REGEX = Regex("^[a-z][a-z0-9-]{0,63}$")
    private val INACTIVE_STATUSES = setOf("disabled", "stopped", "offline", "uninstalled", "error")

    fun discoverHubChat(
        uiManifest: UiManifest,
        bootstrapCapabilities: Map<String, Boolean> = emptyMap(),
    ): HubChatCapability {
        // 1. Authoritative extension registry entries in ui-manifest
        val matchedExt = uiManifest.extensions.firstOrNull { ext ->
            val slug = ext.slug.trim()
            slug.equals(HUB_CHAT_PLUGIN_SLUG, ignoreCase = true) ||
                ext.capabilities.any { it.trim().equals(HUB_CHAT_CAPABILITY_ID, ignoreCase = true) }
        }
        if (matchedExt != null) {
            val normalizedStatus = matchedExt.status?.trim()?.lowercase()
            val normalizedSlug = matchedExt.slug.trim()
            val isActive = matchedExt.enabled &&
                (normalizedStatus == null || normalizedStatus !in INACTIVE_STATUSES) &&
                VALID_PLUGIN_SLUG_REGEX.matches(normalizedSlug)
            return if (isActive) {
                HubChatCapability(installed = true, pluginSlug = normalizedSlug)
            } else {
                HubChatCapability(installed = false, pluginSlug = null)
            }
        }

        // 2. Fallback to slot contributions in ui-manifest (e.g. nav.workspace / view.route)
        val matchedSlot = uiManifest.slots.firstOrNull { slot ->
            slot.extension.trim().equals(HUB_CHAT_PLUGIN_SLUG, ignoreCase = true) ||
                slot.capability?.trim()?.equals(HUB_CHAT_CAPABILITY_ID, ignoreCase = true) == true
        }
        if (matchedSlot != null) {
            val candidateSlug = matchedSlot.extension.trim().ifEmpty { HUB_CHAT_PLUGIN_SLUG }
            if (VALID_PLUGIN_SLUG_REGEX.matches(candidateSlug)) {
                return HubChatCapability(installed = true, pluginSlug = candidateSlug)
            }
        }

        // 3. Fallback to explicit capability flags on ui-manifest or shell bootstrap
        val capEnabled = uiManifest.capabilities[HUB_CHAT_PLUGIN_SLUG] == true ||
            uiManifest.capabilities[HUB_CHAT_CAPABILITY_ID] == true ||
            bootstrapCapabilities[HUB_CHAT_PLUGIN_SLUG] == true ||
            bootstrapCapabilities[HUB_CHAT_CAPABILITY_ID] == true
        if (capEnabled) {
            return HubChatCapability(installed = true, pluginSlug = HUB_CHAT_PLUGIN_SLUG)
        }

        return HubChatCapability(installed = false, pluginSlug = null)
    }

    fun isHubChatInstalled(
        uiManifest: UiManifest,
        bootstrapCapabilities: Map<String, Boolean> = emptyMap(),
    ): Boolean = discoverHubChat(uiManifest, bootstrapCapabilities).installed
}
