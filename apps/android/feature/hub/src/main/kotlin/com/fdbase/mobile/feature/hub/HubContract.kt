package com.fdbase.mobile.feature.hub

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DynamicPluginEntry
import com.fdbase.mobile.core.model.MobileFallbackPolicy
import com.fdbase.mobile.core.model.OrgSummary
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.toneir.DynamicToneIrLoadState
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.ImmutableMap
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.persistentMapOf

@Immutable
data class HubNativeWidgetItem(
    val slot: UiManifestSlot,
    val document: ToneIrDocument,
)

@Immutable
data class HubDynamicSlotItem(
    val slot: UiManifestSlot,
    val toneIrEndpoint: String,
    val pluginSlug: String,
    val fallback: MobileFallbackPolicy? = null,
    val safeEntryUrl: String? = null,
    val loadState: DynamicToneIrLoadState = DynamicToneIrLoadState.Loading,
)

@Immutable
data class HubFallbackCardItem(
    val slot: UiManifestSlot,
    val fallback: MobileFallbackPolicy,
    val safeEntryUrl: String?,
)

enum class HubChatAvailability {
    UNKNOWN,
    AVAILABLE,
    UNAVAILABLE,
}

@Immutable
data class HubUiState(
    val workspaceName: String = "",
    val userDisplayName: String = "",
    val orgMode: String? = null,
    val pendingApprovalsCount: Int = 0,
    val chatAvailability: HubChatAvailability = HubChatAvailability.UNKNOWN,
    val conversations: ImmutableList<ConversationSummary> = persistentListOf(),
    val spaces: ImmutableList<SpaceSummary> = persistentListOf(),
    val selectedSpaceSlug: String? = null,
    val installedPlugins: ImmutableList<DynamicPluginEntry> = persistentListOf(),
    val selectedPluginSlug: String? = null,
    val nativeWidgets: ImmutableList<HubNativeWidgetItem> = persistentListOf(),
    val dynamicSlots: ImmutableList<HubDynamicSlotItem> = persistentListOf(),
    val fallbackCards: ImmutableList<HubFallbackCardItem> = persistentListOf(),
    val actionStatusBySlotId: ImmutableMap<String, ToneIrActionStatus> = persistentMapOf(),
    val activeFiltersBySlotId: ImmutableMap<String, Map<String, String>> = persistentMapOf(),
    val isLoading: Boolean = false,
    val isCreatingConversation: Boolean = false,
    val isOffline: Boolean = false,
    val error: HumanError? = null,
) {
    val activeSpaceSlug: String?
        get() = selectedSpaceSlug?.takeIf { slug ->
            spaces.any { it.slug.equals(slug, ignoreCase = true) }
        } ?: spaces.firstOrNull()?.slug?.takeIf { it.isNotBlank() }

    val isChatAvailable: Boolean
        get() = chatAvailability != HubChatAvailability.UNAVAILABLE

    val isPersonalMode: Boolean
        get() = orgMode?.trim()?.equals(OrgSummary.ORG_MODE_OPC, ignoreCase = true) == true

    val showApprovalsSummary: Boolean
        get() = !isPersonalMode || pendingApprovalsCount > 0

    val selectedPlugin: DynamicPluginEntry?
        get() = selectedPluginSlug?.let { slug ->
            installedPlugins.firstOrNull { it.slug.equals(slug, ignoreCase = true) }
        }
}

sealed interface HubEffect {
    data class OpenConversation(val conversationId: String) : HubEffect
    data object OpenApprovals : HubEffect
    data class OpenApprovalDetail(val approvalId: String) : HubEffect
    data class OpenSpace(val slug: String) : HubEffect
    data class OpenExternalUrl(val url: String) : HubEffect
    data class OpenDeepLink(val uri: String) : HubEffect
    data class BrandUpdated(val brand: BrandConfig) : HubEffect
    data class OrgModeChanged(val mode: String?) : HubEffect
    data class PendingApprovalsCountChanged(val count: Int) : HubEffect
    data object OpenVoiceCapture : HubEffect
    data object SessionExpired : HubEffect
}
