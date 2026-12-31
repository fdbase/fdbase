package com.fdbase.mobile.feature.spaces

import androidx.compose.runtime.Immutable
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.FileTreeNode
import com.fdbase.mobile.core.model.MobileFallbackPolicy
import com.fdbase.mobile.core.model.SearchHit
import com.fdbase.mobile.core.model.SpaceSummary
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.network.SpaceFileBinary
import com.fdbase.mobile.core.network.SpaceFileContent
import com.fdbase.mobile.core.toneir.DynamicToneIrLoadState
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import kotlinx.collections.immutable.ImmutableList
import kotlinx.collections.immutable.ImmutableMap
import kotlinx.collections.immutable.persistentListOf
import kotlinx.collections.immutable.persistentMapOf

enum class SpacesPane {
    LIST,
    TREE,
    FILE_PREVIEW,
    SEARCH,
}

@Immutable
data class SpaceNativeWidgetItem(
    val slot: UiManifestSlot,
    val document: ToneIrDocument,
)

@Immutable
data class SpaceDynamicSlotItem(
    val slot: UiManifestSlot,
    val toneIrEndpoint: String,
    val pluginSlug: String,
    val fallback: MobileFallbackPolicy? = null,
    val safeEntryUrl: String? = null,
    val loadState: DynamicToneIrLoadState = DynamicToneIrLoadState.Loading,
)

@Immutable
data class SpaceFallbackCardItem(
    val slot: UiManifestSlot,
    val fallback: MobileFallbackPolicy,
    val safeEntryUrl: String?,
)

@Immutable
data class SpacesUiState(
    val pane: SpacesPane = SpacesPane.LIST,
    val spaces: ImmutableList<SpaceSummary> = persistentListOf(),
    val activeSpace: SpaceSummary? = null,
    val currentPath: String = "",
    val pathStack: ImmutableList<String> = persistentListOf(),
    val treeNodes: ImmutableList<FileTreeNode> = persistentListOf(),
    val previewFile: SpaceFileContent? = null,
    val previewBinaryFile: SpaceFileBinary? = null,
    val previewMediaKind: SpacePreviewMediaKind = SpacePreviewMediaKind.TEXT,
    val markdownPreviewMode: MarkdownPreviewMode = MarkdownPreviewMode.RENDERED,
    val previewFilePath: String? = null,
    val previewFileName: String? = null,
    val searchQuery: String = "",
    val searchHits: ImmutableList<SearchHit> = persistentListOf(),
    val nativeWidgets: ImmutableList<SpaceNativeWidgetItem> = persistentListOf(),
    val dynamicSlots: ImmutableList<SpaceDynamicSlotItem> = persistentListOf(),
    val fallbackCards: ImmutableList<SpaceFallbackCardItem> = persistentListOf(),
    val actionStatusBySlotId: ImmutableMap<String, ToneIrActionStatus> = persistentMapOf(),
    val activeFiltersBySlotId: ImmutableMap<String, Map<String, String>> = persistentMapOf(),
    val isLoading: Boolean = false,
    val isSearching: Boolean = false,
    val isOffline: Boolean = false,
    val error: HumanError? = null,
)

sealed interface SpacesEffect {
    data class OpenExternalUrl(val url: String) : SpacesEffect
    data class OpenDeepLink(val uri: String) : SpacesEffect
    data class OpenApprovalDetail(val approvalId: String?) : SpacesEffect
    data object SessionExpired : SpacesEffect
}
