package com.fdbase.mobile.feature.spaces

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.FileTreeNodeKind
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneMarkdownText
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.DynamicToneIrSlotCard
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import com.fdbase.mobile.core.toneir.ToneIrActionStatusBanner
import com.fdbase.mobile.core.toneir.ToneIrCallbacks
import com.fdbase.mobile.core.toneir.ToneIrDocumentRenderer
import com.fdbase.mobile.core.toneir.UiManifestSlotFallbackCard
import java.util.Locale

@Composable
fun SpacesRoute(
    viewModel: SpacesViewModel,
    onOpenExternalUrl: (String) -> Unit,
    onSessionExpired: () -> Unit,
    modifier: Modifier = Modifier,
    initialSpaceSlug: String? = null,
    onBackFromDeepLink: (() -> Unit)? = null,
    onOpenDeepLink: (String) -> Unit = {},
    onOpenApprovalDetail: (String?) -> Unit = {},
    onToneExport: (blockId: String, format: String, paperSize: String) -> Unit = { _, _, _ -> },
    onToneFilterChange: (blockId: String, activeFilters: Map<String, String>) -> Unit = { _, _ -> },
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    val context = LocalContext.current

    LaunchedEffect(viewModel, initialSpaceSlug) {
        viewModel.loadSpaces()
        if (!initialSpaceSlug.isNullOrBlank()) {
            viewModel.openSpaceBySlug(initialSpaceSlug)
        }
    }

    DisposableEffect(viewModel, initialSpaceSlug) {
        onDispose {
            val isConfigChange = context.findActivity()?.isChangingConfigurations == true
            if (!initialSpaceSlug.isNullOrBlank() && !isConfigChange) {
                viewModel.resetToList()
            }
        }
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collect { effect ->
                when (effect) {
                    is SpacesEffect.OpenExternalUrl -> onOpenExternalUrl(effect.url)
                    is SpacesEffect.OpenDeepLink -> onOpenDeepLink(effect.uri)
                    is SpacesEffect.OpenApprovalDetail -> onOpenApprovalDetail(effect.approvalId)
                    SpacesEffect.SessionExpired -> onSessionExpired()
                }
            }
        }
    }

    SpacesScreen(
        state = state,
        onRefresh = viewModel::retryCurrentPane,
        onNavigateUp = {
            val isAtDeepLinkRoot = !initialSpaceSlug.isNullOrBlank() &&
                state.pane == SpacesPane.TREE &&
                state.pathStack.isEmpty()
            if (isAtDeepLinkRoot && onBackFromDeepLink != null) {
                onBackFromDeepLink()
            } else {
                viewModel.navigateUp()
            }
        },
        onOpenSpace = viewModel::openSpace,
        onOpenTreeNode = viewModel::openTreeNode,
        onSearchQueryChanged = viewModel::onSearchQueryChanged,
        onSubmitSearch = viewModel::submitSearch,
        onOpenSearchHit = viewModel::openSearchHit,
        onOpenExternalUrl = viewModel::onOpenExternalUrl,
        onOpenDeepLink = viewModel::onOpenDeepLink,
        onOpenApprovalBanner = viewModel::onOpenApprovalBanner,
        onRetryDynamicSlot = viewModel::retryDynamicSlot,
        onExecuteToneAction = viewModel::executeToneAction,
        onSubmitToneForm = viewModel::submitToneForm,
        onDecideToneApproval = viewModel::decideToneApproval,
        onExportToneBlock = { slotId, blockId, format, paperSize ->
            viewModel.exportToneBlock(slotId, blockId, format, paperSize)
            onToneExport(blockId, format, paperSize)
        },
        onToneFilterChanged = { slotId, blockId, filters ->
            viewModel.onToneFilterChanged(slotId, blockId, filters)
            onToneFilterChange(blockId, filters)
        },
        onDismissActionStatus = viewModel::dismissActionStatus,
        onMarkdownPreviewModeChanged = viewModel::setMarkdownPreviewMode,
        onMarkdownLinkClick = viewModel::onMarkdownLinkClick,
        modifier = modifier,
    )
}

@Composable
fun SpacesScreen(
    state: SpacesUiState,
    onRefresh: () -> Unit,
    onNavigateUp: () -> Unit,
    onOpenSpace: (com.fdbase.mobile.core.model.SpaceSummary) -> Unit,
    onOpenTreeNode: (com.fdbase.mobile.core.model.FileTreeNode) -> Unit,
    onSearchQueryChanged: (String) -> Unit,
    onSubmitSearch: () -> Unit,
    onOpenSearchHit: (com.fdbase.mobile.core.model.SearchHit) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
    onOpenDeepLink: (String) -> Unit = {},
    onOpenApprovalBanner: (String?) -> Unit = {},
    onRetryDynamicSlot: (String) -> Unit = {},
    onExecuteToneAction: (slotId: String, pluginSlug: String?, actionUri: String, params: Map<String, String>) -> Unit = { _, _, _, _ -> },
    onSubmitToneForm: (slotId: String, pluginSlug: String?, actionUri: String?, values: Map<String, String>) -> Unit = { _, _, _, _ -> },
    onDecideToneApproval: (slotId: String, pluginSlug: String?, blockId: String, actionUri: String?, approve: Boolean, note: String?) -> Unit = { _, _, _, _, _, _ -> },
    onExportToneBlock: (slotId: String, blockId: String, format: String, paperSize: String) -> Unit = { _, _, _, _ -> },
    onToneFilterChanged: (slotId: String, blockId: String, activeFilters: Map<String, String>) -> Unit = { _, _, _ -> },
    onDismissActionStatus: (String) -> Unit = {},
    onMarkdownPreviewModeChanged: (MarkdownPreviewMode) -> Unit = {},
    onMarkdownLinkClick: (String) -> Unit = {},
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    val topTitle = when (state.pane) {
        SpacesPane.LIST -> "空间"
        SpacesPane.TREE -> state.activeSpace?.name ?: "文件浏览"
        SpacesPane.FILE_PREVIEW -> state.previewFile?.name?.takeIf { it.isNotBlank() }
            ?: state.previewBinaryFile?.name?.takeIf { it.isNotBlank() }
            ?: state.previewFileName?.takeIf { it.isNotBlank() }
            ?: state.previewFile?.path?.substringAfterLast("/")
            ?: "文档预览"
        SpacesPane.SEARCH -> "搜索结果"
    }
    val topSubtitle = when (state.pane) {
        SpacesPane.TREE -> state.currentPath.takeIf { it.isNotBlank() }
        SpacesPane.FILE_PREVIEW -> state.previewFile?.path?.takeIf { it.isNotBlank() }
            ?: state.previewBinaryFile?.path?.takeIf { it.isNotBlank() }
            ?: state.previewFilePath?.takeIf { it.isNotBlank() }
        else -> null
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .imePadding(),
    ) {
        ToneTopBar(
            title = topTitle,
            subtitle = topSubtitle,
            navigationIcon = if (state.pane != SpacesPane.LIST) {
                {
                    ToneIconButton(
                        onClick = onNavigateUp,
                        contentDescription = "返回上一级",
                    ) {
                        ToneText(text = "←", style = ToneTheme.typography.lg)
                    }
                }
            } else {
                null
            },
            actions = {
                if (state.pane == SpacesPane.LIST) {
                    ToneIconButton(
                        onClick = onRefresh,
                        contentDescription = "刷新空间列表",
                        enabled = !state.isLoading,
                    ) {
                        if (state.isLoading) {
                            ToneSpinner(size = spacing.space4, contentDescription = "正在加载")
                        } else {
                            ToneText(text = "↻", style = ToneTheme.typography.lg)
                        }
                    }
                }
            },
        )

        if (state.pane != SpacesPane.FILE_PREVIEW) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = spacing.space4, vertical = spacing.space3),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                ToneTextField(
                    value = state.searchQuery,
                    onValueChange = onSearchQueryChanged,
                    placeholder = "搜索工作区资料…",
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    onSubmit = onSubmitSearch,
                    modifier = Modifier
                        .weight(1f)
                        .semantics { testTag = "spaces_search_input" },
                )
                ToneButton(
                    label = "搜索",
                    onClick = onSubmitSearch,
                    variant = ToneButtonVariant.Secondary,
                    enabled = state.searchQuery.isNotBlank() && !state.isSearching,
                    loading = state.isSearching,
                    modifier = Modifier.semantics { testTag = "spaces_search_btn" },
                )
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = spacing.space4, vertical = spacing.space3),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            if (state.isOffline) {
                item(key = "spaces_offline", contentType = "banner") {
                    ToneInlineBanner(
                        title = "当前处于离线模式",
                        message = "正在展示最近缓存的空间列表，联网后可浏览完整文件与检索。",
                        tone = ToneSemanticTone.Neutral,
                        actionLabel = "重试",
                        onAction = onRefresh,
                    )
                }
            }

            state.error?.let { humanError ->
                item(key = "spaces_error", contentType = "error") {
                    ToneHumanErrorView(
                        error = humanError,
                        onAction = onRefresh,
                    )
                }
            }

            when (state.pane) {
                SpacesPane.LIST -> {
                    fun spaceCallbacks(slotId: String, pluginSlug: String?): ToneIrCallbacks = ToneIrCallbacks(
                        onAction = { actionUri, params ->
                            onExecuteToneAction(slotId, pluginSlug, actionUri, params)
                        },
                        onApprove = { blockId, actionUri, note ->
                            onDecideToneApproval(slotId, pluginSlug, blockId, actionUri, true, note)
                        },
                        onReject = { blockId, actionUri, note ->
                            onDecideToneApproval(slotId, pluginSlug, blockId, actionUri, false, note)
                        },
                        onExport = { blockId, format, paperSize ->
                            onExportToneBlock(slotId, blockId, format, paperSize)
                        },
                        onFormSubmit = { _, actionUri, values ->
                            onSubmitToneForm(slotId, pluginSlug, actionUri, values)
                        },
                        onFilterChange = { blockId, activeFilters ->
                            onToneFilterChanged(slotId, blockId, activeFilters)
                        },
                        onOpenDeepLink = onOpenDeepLink,
                    )

                    if (state.nativeWidgets.isNotEmpty()) {
                        items(
                            items = state.nativeWidgets,
                            key = { "space_l1_${it.slot.id}" },
                            contentType = { "space_l1_widget" },
                        ) { widget ->
                            Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                                ToneIrDocumentRenderer(
                                    document = widget.document,
                                    callbacks = spaceCallbacks(widget.slot.id, widget.slot.extension),
                                    onRetry = onRefresh,
                                )
                                val actionStatus = state.actionStatusBySlotId[widget.slot.id] ?: ToneIrActionStatus.Idle
                                if (actionStatus != ToneIrActionStatus.Idle) {
                                    ToneIrActionStatusBanner(
                                        status = actionStatus,
                                        onOpenApproval = onOpenApprovalBanner,
                                        onDismiss = { onDismissActionStatus(widget.slot.id) },
                                    )
                                }
                            }
                        }
                    }

                    if (state.dynamicSlots.isNotEmpty()) {
                        items(
                            items = state.dynamicSlots,
                            key = { "space_dyn_${it.slot.id}" },
                            contentType = { "space_dynamic_slot" },
                        ) { item ->
                            DynamicToneIrSlotCard(
                                slot = item.slot,
                                loadState = item.loadState,
                                fallback = item.fallback,
                                safeEntryUrl = item.safeEntryUrl,
                                onRetry = { onRetryDynamicSlot(item.slot.id) },
                                onOpenExternalUrl = onOpenExternalUrl,
                                callbacks = spaceCallbacks(item.slot.id, item.pluginSlug),
                                actionStatus = state.actionStatusBySlotId[item.slot.id] ?: ToneIrActionStatus.Idle,
                                onOpenApproval = onOpenApprovalBanner,
                                onDismissActionStatus = { onDismissActionStatus(item.slot.id) },
                            )
                        }
                    }

                    if (state.fallbackCards.isNotEmpty()) {
                        items(
                            items = state.fallbackCards,
                            key = { "space_fb_${it.slot.id}" },
                            contentType = { "space_fallback_card" },
                        ) { card ->
                            UiManifestSlotFallbackCard(
                                slot = card.slot,
                                fallback = card.fallback,
                                safeEntryUrl = card.safeEntryUrl,
                                onOpenExternalUrl = onOpenExternalUrl,
                            )
                        }
                    }

                    if (state.spaces.isEmpty() && !state.isLoading && state.error == null) {
                        item(key = "spaces_empty", contentType = "empty") {
                            ToneEmptyState(
                                title = "暂无可访问的空间",
                                description = "您加入的资料库与协作空间将显示在此处。",
                            )
                        }
                    } else if (state.spaces.isNotEmpty()) {
                        items(
                            items = state.spaces,
                            key = { it.id },
                            contentType = { "space_row" },
                        ) { space ->
                            ToneCard(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .defaultMinSize(minHeight = spacing.minTouchTarget)
                                    .semantics(mergeDescendants = true) { testTag = "space_item_${space.slug}" }
                                    .clickable(role = Role.Button, onClick = { onOpenSpace(space) }),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(spacing.space1),
                                    ) {
                                        ToneText(
                                            text = space.name,
                                            color = colors.ink,
                                            style = ToneTheme.typography.lg,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        space.description?.takeIf { it.isNotBlank() }?.let { desc ->
                                            ToneText(
                                                text = desc,
                                                color = colors.inkMuted,
                                                style = ToneTheme.typography.caption,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    if (space.fileCount > 0) {
                                        Spacer(modifier = Modifier.width(spacing.space3))
                                        ToneBadge(
                                            label = "${space.fileCount} 项",
                                            tone = ToneSemanticTone.Neutral,
                                            tabular = true,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                SpacesPane.TREE -> {
                    val activeSlug = state.activeSpace?.slug?.takeIf { it.isNotBlank() }
                    if (activeSlug != null) {
                        item(key = "tree_quick_entries", contentType = "space_quick_entries") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState())
                                    .semantics { testTag = "spaces_detail_quick_entries" },
                                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                            ) {
                                ToneChip(
                                    label = "知识库",
                                    selected = false,
                                    onClick = { onOpenDeepLink("fdb://kb/$activeSlug") },
                                    modifier = Modifier.semantics { testTag = "spaces_quick_kb" },
                                )
                                ToneChip(
                                    label = "多维表",
                                    selected = false,
                                    onClick = { onOpenDeepLink("fdb://tables/$activeSlug") },
                                    modifier = Modifier.semantics { testTag = "spaces_quick_tables" },
                                )
                                ToneChip(
                                    label = "日程",
                                    selected = false,
                                    onClick = { onOpenDeepLink("fdb://calendar/$activeSlug") },
                                    modifier = Modifier.semantics { testTag = "spaces_quick_calendar" },
                                )
                                ToneChip(
                                    label = "本体",
                                    selected = false,
                                    onClick = { onOpenDeepLink("fdb://ontology/$activeSlug") },
                                    modifier = Modifier.semantics { testTag = "spaces_quick_ontology" },
                                )
                            }
                        }
                    }

                    if (state.treeNodes.isEmpty() && !state.isLoading && state.error == null) {
                        item(key = "tree_empty", contentType = "empty") {
                            ToneEmptyState(
                                title = "当前目录为空",
                                description = "此目录下还没有文件或子目录。",
                            )
                        }
                    } else if (state.treeNodes.isNotEmpty()) {
                        items(
                            items = state.treeNodes,
                            key = { it.path },
                            contentType = { "tree_node" },
                        ) { node ->
                            val isDir = node.kind == FileTreeNodeKind.DIRECTORY
                            ToneCard(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .defaultMinSize(minHeight = spacing.minTouchTarget)
                                    .semantics(mergeDescendants = true) {}
                                    .clickable(role = Role.Button, onClick = { onOpenTreeNode(node) }),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(spacing.space1),
                                    ) {
                                        ToneText(
                                            text = if (isDir) "${node.name}/" else node.name,
                                            color = colors.ink,
                                            style = ToneTheme.typography.base,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        ToneText(
                                            text = if (isDir) "文件夹" else formatFileSize(node.sizeBytes),
                                            color = colors.inkMuted,
                                            style = ToneTheme.typography.xs.tabularNums(),
                                        )
                                    }
                                    ToneText(
                                        text = "›",
                                        color = colors.inkFaint,
                                        style = ToneTheme.typography.lg,
                                    )
                                }
                            }
                        }
                    }
                }

                SpacesPane.FILE_PREVIEW -> {
                    val file = state.previewFile
                    val binary = state.previewBinaryFile
                    if (state.isLoading && file == null && binary == null) {
                        item(key = "file_loading", contentType = "loading") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = spacing.space6),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                ToneSpinner(contentDescription = "正在读取文档")
                                Spacer(modifier = Modifier.width(spacing.space2))
                                ToneText(
                                    text = "正在读取文件内容…",
                                    color = colors.inkMuted,
                                    style = ToneTheme.typography.sm,
                                )
                            }
                        }
                    } else if (binary != null && state.previewMediaKind == SpacePreviewMediaKind.IMAGE) {
                        item(key = "image_preview_card", contentType = "image_preview") {
                            NativeImagePreviewCard(
                                binary = binary,
                                sizeLabel = formatFileSize(binary.sizeBytes),
                            )
                        }
                    } else if (binary != null && state.previewMediaKind == SpacePreviewMediaKind.PDF) {
                        item(key = "pdf_preview_card", contentType = "pdf_preview") {
                            NativePdfPreviewCard(
                                binary = binary,
                                sizeLabel = formatFileSize(binary.sizeBytes),
                            )
                        }
                    } else if (file != null) {
                        val isMarkdown = state.previewMediaKind == SpacePreviewMediaKind.MARKDOWN ||
                            SpaceFilePreviewSupport.isMarkdownFile(file.path, file.mimeType)
                        item(key = "file_preview_card", contentType = "file_preview") {
                            ToneCard(modifier = Modifier.fillMaxWidth()) {
                                Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        ToneBadge(label = "只读预览", tone = ToneSemanticTone.Neutral)
                                        if (file.sizeBytes > 0L) {
                                            ToneText(
                                                text = formatFileSize(file.sizeBytes),
                                                color = colors.inkFaint,
                                                style = ToneTheme.typography.xs.tabularNums(),
                                            )
                                        }
                                    }
                                    if (isMarkdown) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            ToneChip(
                                                label = "渲染预览",
                                                selected = state.markdownPreviewMode == MarkdownPreviewMode.RENDERED,
                                                onClick = { onMarkdownPreviewModeChanged(MarkdownPreviewMode.RENDERED) },
                                                modifier = Modifier.semantics { testTag = "spaces_md_rendered_chip" },
                                            )
                                            ToneChip(
                                                label = "原始文本",
                                                selected = state.markdownPreviewMode == MarkdownPreviewMode.RAW,
                                                onClick = { onMarkdownPreviewModeChanged(MarkdownPreviewMode.RAW) },
                                                modifier = Modifier.semantics { testTag = "spaces_md_raw_chip" },
                                            )
                                        }
                                    }
                                    ToneDivider(subtle = true)
                                    if (isMarkdown && state.markdownPreviewMode == MarkdownPreviewMode.RENDERED) {
                                        if (file.content.isBlank()) {
                                            ToneText(
                                                text = "（该文件内容为空）",
                                                color = colors.inkMuted,
                                                style = ToneTheme.typography.base,
                                            )
                                        } else {
                                            ToneMarkdownText(
                                                markdown = file.content,
                                                color = colors.ink,
                                                baseStyle = ToneTheme.typography.base,
                                                onLinkClick = onMarkdownLinkClick,
                                                modifier = Modifier.fillMaxWidth(),
                                            )
                                        }
                                    } else {
                                        ToneText(
                                            text = file.content.ifBlank { "（该文件内容为空）" },
                                            color = colors.ink,
                                            style = if (isMarkdown || isCodeFile(file.path, file.mimeType)) {
                                                ToneTheme.typography.code
                                            } else {
                                                ToneTheme.typography.base
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                SpacesPane.SEARCH -> {
                    if (state.searchHits.isEmpty() && !state.isSearching && state.error == null) {
                        item(key = "search_empty", contentType = "empty") {
                            ToneEmptyState(
                                title = "未找到匹配内容",
                                description = "请尝试更换关键词后重新搜索。",
                            )
                        }
                    } else if (state.searchHits.isNotEmpty()) {
                        items(
                            items = state.searchHits,
                            key = { it.id },
                            contentType = { "search_hit" },
                        ) { hit ->
                            ToneCard(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .defaultMinSize(minHeight = spacing.minTouchTarget)
                                    .semantics(mergeDescendants = true) {}
                                    .clickable(role = Role.Button, onClick = { onOpenSearchHit(hit) }),
                            ) {
                                Column(verticalArrangement = Arrangement.spacedBy(spacing.space1)) {
                                    ToneText(
                                        text = hit.title,
                                        color = colors.ink,
                                        style = ToneTheme.typography.base,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (hit.snippet.isNotBlank() && hit.snippet != hit.title) {
                                        ToneText(
                                            text = hit.snippet,
                                            color = colors.inkSecondary,
                                            style = ToneTheme.typography.caption,
                                            maxLines = 3,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    hit.path?.takeIf { it.isNotBlank() }?.let { p ->
                                        val displayPath = if (hit.spaceSlug.isNotBlank()) "${hit.spaceSlug}/$p" else p
                                        ToneText(
                                            text = displayPath,
                                            color = colors.inkFaint,
                                            style = ToneTheme.typography.xs,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            item(key = "spaces_bottom_spacer", contentType = "spacer") {
                Spacer(modifier = Modifier.height(spacing.space4))
            }
        }
    }
}

private fun formatFileSize(bytes: Long): String = when {
    bytes <= 0L -> "0 B"
    bytes < 1024L -> "$bytes B"
    bytes < 1024L * 1024L -> "${bytes / 1024L} KB"
    else -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

private fun isCodeFile(path: String, mimeType: String?): Boolean {
    val lower = path.lowercase()
    return lower.endsWith(".json") ||
        lower.endsWith(".yaml") ||
        lower.endsWith(".yml") ||
        lower.endsWith(".kt") ||
        lower.endsWith(".go") ||
        lower.endsWith(".ts") ||
        lower.endsWith(".py") ||
        mimeType?.contains("json", ignoreCase = true) == true
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
