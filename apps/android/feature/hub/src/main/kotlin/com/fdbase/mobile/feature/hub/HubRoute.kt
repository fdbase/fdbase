package com.fdbase.mobile.feature.hub

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.BrandConfig
import com.fdbase.mobile.core.model.ConversationSummary
import com.fdbase.mobile.core.model.DynamicPluginEntry
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneText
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

@Composable
fun HubRoute(
    viewModel: HubViewModel,
    onOpenConversation: (String) -> Unit,
    onOpenApprovals: () -> Unit,
    onOpenSpace: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenDeepLink: (String) -> Unit,
    onBrandUpdated: (BrandConfig) -> Unit,
    onPendingApprovalsCountChanged: (Int) -> Unit,
    onSessionExpired: () -> Unit,
    modifier: Modifier = Modifier,
    onOrgModeChanged: (String?) -> Unit = {},
    onOpenApprovalDetail: (String) -> Unit = { onOpenApprovals() },
    onOpenVoiceCapture: () -> Unit = {},
    initialPluginSlug: String? = null,
    onToneExport: (blockId: String, format: String, paperSize: String) -> Unit = { _, _, _ -> },
    onToneFilterChange: (blockId: String, activeFilters: Map<String, String>) -> Unit = { _, _ -> },
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(viewModel) {
        viewModel.load()
    }

    var consumedInitialPluginSlug by rememberSaveable { mutableStateOf<String?>(null) }

    LaunchedEffect(initialPluginSlug, state.installedPlugins) {
        val targetSlug = initialPluginSlug?.takeIf { it.isNotBlank() }
        if (targetSlug != null && targetSlug != consumedInitialPluginSlug && state.installedPlugins.any { it.slug.equals(targetSlug, ignoreCase = true) }) {
            consumedInitialPluginSlug = targetSlug
            viewModel.openPlugin(targetSlug)
        }
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collect { effect ->
                when (effect) {
                    is HubEffect.OpenConversation -> onOpenConversation(effect.conversationId)
                    HubEffect.OpenApprovals -> onOpenApprovals()
                    is HubEffect.OpenApprovalDetail -> onOpenApprovalDetail(effect.approvalId)
                    is HubEffect.OpenSpace -> onOpenSpace(effect.slug)
                    is HubEffect.OpenExternalUrl -> onOpenExternalUrl(effect.url)
                    is HubEffect.OpenDeepLink -> onOpenDeepLink(effect.uri)
                    is HubEffect.BrandUpdated -> onBrandUpdated(effect.brand)
                    is HubEffect.OrgModeChanged -> onOrgModeChanged(effect.mode)
                    is HubEffect.PendingApprovalsCountChanged -> onPendingApprovalsCountChanged(effect.count)
                    HubEffect.OpenVoiceCapture -> onOpenVoiceCapture()
                    HubEffect.SessionExpired -> onSessionExpired()
                }
            }
        }
    }

    HubScreen(
        state = state,
        onRefresh = viewModel::load,
        onCreateConversation = { viewModel.createNewConversation() },
        onOpenVoiceCapture = viewModel::onVoiceCaptureClicked,
        onConversationClick = viewModel::onConversationClicked,
        onApprovalsClick = viewModel::onApprovalsClicked,
        onOpenApprovalBanner = viewModel::onOpenApprovalFromBanner,
        onOpenExternalUrl = viewModel::onOpenExternalUrl,
        onOpenDeepLink = viewModel::onOpenDeepLink,
        onSelectActiveSpace = viewModel::selectActiveSpace,
        onOpenPlugin = viewModel::openPlugin,
        onClosePlugin = viewModel::closePlugin,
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
        modifier = modifier,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HubScreen(
    state: HubUiState,
    onRefresh: () -> Unit,
    onCreateConversation: () -> Unit,
    onConversationClick: (String) -> Unit,
    onApprovalsClick: () -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenDeepLink: (String) -> Unit,
    modifier: Modifier = Modifier,
    onOpenVoiceCapture: () -> Unit = {},
    onSelectActiveSpace: (String) -> Unit = {},
    onOpenApprovalBanner: (String?) -> Unit = { onApprovalsClick() },
    onOpenPlugin: (String) -> Unit = {},
    onClosePlugin: () -> Unit = {},
    onRetryDynamicSlot: (String) -> Unit = {},
    onExecuteToneAction: (slotId: String, pluginSlug: String?, actionUri: String, params: Map<String, String>) -> Unit = { _, _, _, _ -> },
    onSubmitToneForm: (slotId: String, pluginSlug: String?, actionUri: String?, values: Map<String, String>) -> Unit = { _, _, _, _ -> },
    onDecideToneApproval: (slotId: String, pluginSlug: String?, blockId: String, actionUri: String?, approve: Boolean, note: String?) -> Unit = { _, _, _, _, _, _ -> },
    onExportToneBlock: (slotId: String, blockId: String, format: String, paperSize: String) -> Unit = { _, _, _, _ -> },
    onToneFilterChanged: (slotId: String, blockId: String, activeFilters: Map<String, String>) -> Unit = { _, _, _ -> },
    onDismissActionStatus: (String) -> Unit = {},
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing


    val hasL1InteractiveBlocks = state.nativeWidgets.isNotEmpty() || state.dynamicSlots.isNotEmpty()

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg),
    ) {
        ToneTopBar(
            title = state.workspaceName.ifBlank { "指挥中心" },
            subtitle = state.userDisplayName.takeIf { it.isNotBlank() },
            actions = {
                ToneIconButton(
                    onClick = onRefresh,
                    contentDescription = "刷新指挥中心",
                    enabled = !state.isLoading,
                ) {
                    if (state.isLoading) {
                        ToneSpinner(size = spacing.space4, contentDescription = "正在加载")
                    } else {
                        ToneText(text = "↻", style = ToneTheme.typography.lg)
                    }
                }
            },
        )

        // Pinned offline banner above scrollable LazyColumn so it stays visible while scrolling
        if (state.isOffline) {
            ToneInlineBanner(
                title = "当前处于离线模式",
                message = "正在展示最近一次同步的本地缓存内容，恢复网络后点击重试即可同步。",
                tone = ToneSemanticTone.Neutral,
                actionLabel = "重试",
                onAction = onRefresh,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(
                horizontal = spacing.space4,
                vertical = spacing.space4,
            ),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            state.error?.let { humanError ->
                item(key = "error_view", contentType = "error") {
                    ToneHumanErrorView(
                        error = humanError,
                        onAction = onRefresh,
                    )
                }
            }

            // Single Primary CTA per viewport (demote when L1 Tone IR blocks are present)
            if (state.isChatAvailable) {
                item(key = "new_chat_cta", contentType = "primary_cta") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                    ) {
                        ToneButton(
                            label = "新建对话",
                            onClick = onCreateConversation,
                            variant = if (hasL1InteractiveBlocks) ToneButtonVariant.Secondary else ToneButtonVariant.Primary,
                            enabled = !state.isOffline && !state.isCreatingConversation,
                            loading = state.isCreatingConversation,
                            modifier = Modifier
                                .weight(1f)
                                .semantics { testTag = "hub_new_chat_btn" },
                        )
                        ToneButton(
                            label = "语音采集",
                            onClick = onOpenVoiceCapture,
                            variant = ToneButtonVariant.Secondary,
                            modifier = Modifier.semantics { testTag = "hub_voice_capture_btn" },
                        )
                    }
                }
            } else {
                item(key = "chat_unavailable_banner", contentType = "banner") {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        ToneInlineBanner(
                            title = "协作对话未在此工作区启用",
                            message = "当前工作区未安装协作对话组件，您仍可正常使用已安装的扩展、空间与工作台。",
                            tone = ToneSemanticTone.Neutral,
                            modifier = Modifier.semantics { testTag = "hub_chat_unavailable_banner" },
                        )
                        ToneButton(
                            label = "语音采集",
                            onClick = onOpenVoiceCapture,
                            variant = ToneButtonVariant.Secondary,
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { testTag = "hub_voice_capture_btn" },
                        )
                    }
                }
            }

            // Pending approvals summary card (silenced in personal OPC mode when pending == 0)
            if (state.showApprovalsSummary) {
                item(key = "approvals_summary", contentType = "approvals_summary") {
                    ToneCard(
                        modifier = Modifier
                            .fillMaxWidth()
                            .defaultMinSize(minHeight = spacing.minTouchTarget)
                            .semantics(mergeDescendants = true) { testTag = "hub_approvals_card" }
                            .clickable(role = Role.Button, onClick = onApprovalsClick),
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
                                    text = "待审批事项",
                                    color = colors.ink,
                                    style = ToneTheme.typography.lg,
                                )
                                ToneText(
                                    text = if (state.pendingApprovalsCount > 0) {
                                        "有需要您确认的操作请求"
                                    } else {
                                        "当前暂无待处理审批"
                                    },
                                    color = colors.inkMuted,
                                    style = ToneTheme.typography.caption,
                                )
                            }
                            Spacer(modifier = Modifier.width(spacing.space3))
                            ToneBadge(
                                label = state.pendingApprovalsCount.toString(),
                                tone = if (state.pendingApprovalsCount > 0) {
                                    ToneSemanticTone.Warning
                                } else {
                                    ToneSemanticTone.Neutral
                                },
                                tabular = true,
                            )
                        }
                    }
                }
            }

            // Decoupled quick entries to expanded workspaces via fdb:// deep links (zero cross-feature imports)
            item(key = "expanded_workspaces_section", contentType = "expanded_workspaces") {
                val primarySpaceSlug = state.activeSpaceSlug
                ToneCard(
                    modifier = Modifier
                        .fillMaxWidth()
                        .semantics { testTag = "hub_expanded_workspaces_section" },
                ) {
                    ToneText(
                        text = "工作区视图",
                        color = colors.ink,
                        style = ToneTheme.typography.lg,
                    )
                    if (state.spaces.size > 1) {
                        Spacer(modifier = Modifier.height(spacing.space2))
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .semantics { testTag = "hub_space_switcher_strip" },
                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        ) {
                            state.spaces.forEach { space ->
                                ToneChip(
                                    label = space.name.ifBlank { space.slug },
                                    selected = space.slug.equals(primarySpaceSlug, ignoreCase = true),
                                    onClick = { onSelectActiveSpace(space.slug) },
                                    modifier = Modifier.semantics { testTag = "hub_space_chip_${space.slug}" },
                                )
                            }
                        }
                    }
                    Spacer(modifier = Modifier.height(spacing.space3))
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        verticalArrangement = Arrangement.spacedBy(spacing.space2),
                    ) {
                        if (primarySpaceSlug != null) {
                            ToneChip(
                                label = "知识库",
                                selected = false,
                                onClick = { onOpenDeepLink("fdb://kb/$primarySpaceSlug") },
                                modifier = Modifier.semantics { testTag = "hub_quick_kb" },
                            )
                            ToneChip(
                                label = "多维表",
                                selected = false,
                                onClick = { onOpenDeepLink("fdb://tables/$primarySpaceSlug") },
                                modifier = Modifier.semantics { testTag = "hub_quick_tables" },
                            )
                        }
                        ToneChip(
                            label = "日程",
                            selected = false,
                            onClick = {
                                val uri = if (primarySpaceSlug != null) {
                                    "fdb://calendar/$primarySpaceSlug"
                                } else {
                                    "fdb://calendar"
                                }
                                onOpenDeepLink(uri)
                            },
                            modifier = Modifier.semantics { testTag = "hub_quick_calendar" },
                        )
                        if (primarySpaceSlug != null) {
                            ToneChip(
                                label = "本体",
                                selected = false,
                                onClick = { onOpenDeepLink("fdb://ontology/$primarySpaceSlug") },
                                modifier = Modifier.semantics { testTag = "hub_quick_ontology" },
                            )
                        }
                    }
                }
            }

            // Dynamically discovered installed external plugins ("应用与扩展" — native vector icon + semantic color cards)
            if (state.installedPlugins.isNotEmpty()) {
                item(key = "installed_plugins_section", contentType = "plugins_section") {
                    ToneCard(
                        modifier = Modifier
                            .fillMaxWidth()
                            .semantics { testTag = "hub_plugins_section" },
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ToneText(
                                text = "应用与扩展",
                                color = colors.ink,
                                style = ToneTheme.typography.lg,
                            )
                            ToneBadge(
                                label = "${state.installedPlugins.size}",
                                tone = ToneSemanticTone.Neutral,
                                tabular = true,
                            )
                        }
                        Spacer(modifier = Modifier.height(spacing.space3))
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(spacing.space2),
                        ) {
                            state.installedPlugins.chunked(2).forEach { rowPlugins ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                ) {
                                    rowPlugins.forEach { plugin ->
                                        val isSelected = state.selectedPluginSlug.equals(plugin.slug, ignoreCase = true)
                                        val visualSpec = HubPluginVisualCatalog.resolve(plugin.slug, plugin.icon)
                                        val modeLabel = when {
                                            plugin.hasDynamicToneIr -> "实时视图"
                                            plugin.hasEmbeddedToneIr -> "原生视图"
                                            else -> "摘要"
                                        }
                                        val cardBorderColor = if (isSelected) colors.primary else colors.borderSubtle
                                        val cardBgColor = if (isSelected) colors.bgSelected else colors.bgSurface

                                        Row(
                                            modifier = Modifier
                                                .weight(1f)
                                                .defaultMinSize(minHeight = spacing.minTouchTarget)
                                                .clip(ToneTheme.shapes.lg)
                                                .background(cardBgColor)
                                                .border(1.dp, cardBorderColor, ToneTheme.shapes.lg)
                                                .semantics(mergeDescendants = true) { testTag = "hub_plugin_${plugin.slug}" }
                                                .clickable(role = Role.Button) { onOpenPlugin(plugin.slug) }
                                                .padding(horizontal = spacing.space3, vertical = spacing.space2),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                        ) {
                                            HubPluginIconTile(spec = visualSpec)
                                            Column(
                                                modifier = Modifier.weight(1f),
                                                verticalArrangement = Arrangement.spacedBy(spacing.space0_5),
                                            ) {
                                                ToneText(
                                                    text = plugin.displayTitle(preferZh = true),
                                                    color = colors.ink,
                                                    style = ToneTheme.typography.sm,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                ToneText(
                                                    text = modeLabel,
                                                    color = colors.inkMuted,
                                                    style = ToneTheme.typography.xs,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                        }
                                    }
                                    if (rowPlugins.size == 1) {
                                        Spacer(modifier = Modifier.weight(1f))
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Native L1 Tone IR workspace widgets (static embedded)
            if (state.nativeWidgets.isNotEmpty()) {
                items(
                    items = state.nativeWidgets,
                    key = { "l1_${it.slot.id}" },
                    contentType = { "l1_widget" },
                ) { widget ->
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
                        val widgetCallbacks = rememberHubToneIrCallbacks(
                            slotId = widget.slot.id,
                            pluginSlug = widget.slot.extension,
                            onExecuteToneAction = onExecuteToneAction,
                            onSubmitToneForm = onSubmitToneForm,
                            onDecideToneApproval = onDecideToneApproval,
                            onExportToneBlock = onExportToneBlock,
                            onToneFilterChanged = onToneFilterChanged,
                            onOpenDeepLink = onOpenDeepLink,
                        )
                        ToneIrDocumentRenderer(
                            document = widget.document,
                            callbacks = widgetCallbacks,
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

            // Dynamic Tone IR slots (live-fetched from tone_ir_endpoint with offline summary-card fallback)
            if (state.dynamicSlots.isNotEmpty()) {
                items(
                    items = state.dynamicSlots,
                    key = { "dyn_${it.slot.id}" },
                    contentType = { "dynamic_tone_slot" },
                ) { item ->
                    val slotCallbacks = rememberHubToneIrCallbacks(
                        slotId = item.slot.id,
                        pluginSlug = item.pluginSlug,
                        onExecuteToneAction = onExecuteToneAction,
                        onSubmitToneForm = onSubmitToneForm,
                        onDecideToneApproval = onDecideToneApproval,
                        onExportToneBlock = onExportToneBlock,
                        onToneFilterChanged = onToneFilterChanged,
                        onOpenDeepLink = onOpenDeepLink,
                    )
                    DynamicToneIrSlotCard(
                        slot = item.slot,
                        loadState = item.loadState,
                        fallback = item.fallback,
                        safeEntryUrl = item.safeEntryUrl,
                        onRetry = { onRetryDynamicSlot(item.slot.id) },
                        onOpenExternalUrl = onOpenExternalUrl,
                        callbacks = slotCallbacks,
                        actionStatus = state.actionStatusBySlotId[item.slot.id] ?: ToneIrActionStatus.Idle,
                        onOpenApproval = onOpenApprovalBanner,
                        onDismissActionStatus = { onDismissActionStatus(item.slot.id) },
                    )
                }
            }

            // Desktop-only ui-manifest fallback summary cards (without tone_ir_endpoint)
            if (state.fallbackCards.isNotEmpty()) {
                items(
                    items = state.fallbackCards,
                    key = { "fb_${it.slot.id}" },
                    contentType = { "fallback_card" },
                ) { card ->
                    UiManifestSlotFallbackCard(
                        slot = card.slot,
                        fallback = card.fallback,
                        safeEntryUrl = card.safeEntryUrl,
                        onOpenExternalUrl = onOpenExternalUrl,
                    )
                }
            }

            // Recent conversations section (gracefully hidden when hub-chat plugin is absent)
            if (state.isChatAvailable) {
                item(key = "conversations_header", contentType = "section_header") {
                    ToneText(
                        text = "最近对话",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.sm,
                        modifier = Modifier.padding(top = spacing.space2),
                    )
                }

                if (state.conversations.isEmpty() && !state.isLoading) {
                    item(key = "conversations_empty", contentType = "empty") {
                        ToneEmptyState(
                            title = "还没有对话记录",
                            description = "点击上方「新建对话」，即可向工作区智能助手提问或发起协作。",
                        )
                    }
                } else {
                    items(
                        items = state.conversations,
                        key = { it.id },
                        contentType = { "conversation_row" },
                    ) { conv ->
                        ConversationRowCard(
                            conversation = conv,
                            onClick = { onConversationClick(conv.id) },
                        )
                    }
                }
            }

            item(key = "bottom_spacer", contentType = "spacer") {
                Spacer(modifier = Modifier.height(spacing.space4))
            }
        }
    }

    // Native plugin detail sheet showing live Tone IR / fallback summary cards for the chosen external plugin
    val activePlugin = state.selectedPlugin
    ToneBottomSheet(
        visible = activePlugin != null,
        onDismissRequest = onClosePlugin,
        title = activePlugin?.displayTitle(preferZh = true).orEmpty(),
    ) {
        if (activePlugin != null) {
            PluginDetailSheetContent(
                plugin = activePlugin,
                state = state,
                onExecuteToneAction = onExecuteToneAction,
                onSubmitToneForm = onSubmitToneForm,
                onDecideToneApproval = onDecideToneApproval,
                onExportToneBlock = onExportToneBlock,
                onToneFilterChanged = onToneFilterChanged,
                onOpenDeepLink = onOpenDeepLink,
                onRetryDynamicSlot = onRetryDynamicSlot,
                onOpenExternalUrl = onOpenExternalUrl,
                onOpenApprovalBanner = onOpenApprovalBanner,
                onDismissActionStatus = onDismissActionStatus,
                onRefresh = onRefresh,
            )
        }
    }
}

@Composable
private fun rememberHubToneIrCallbacks(
    slotId: String,
    pluginSlug: String?,
    onExecuteToneAction: (slotId: String, pluginSlug: String?, actionUri: String, params: Map<String, String>) -> Unit,
    onSubmitToneForm: (slotId: String, pluginSlug: String?, actionUri: String?, values: Map<String, String>) -> Unit,
    onDecideToneApproval: (slotId: String, pluginSlug: String?, blockId: String, actionUri: String?, approve: Boolean, note: String?) -> Unit,
    onExportToneBlock: (slotId: String, blockId: String, format: String, paperSize: String) -> Unit,
    onToneFilterChanged: (slotId: String, blockId: String, activeFilters: Map<String, String>) -> Unit,
    onOpenDeepLink: (String) -> Unit,
): ToneIrCallbacks = remember(
    slotId,
    pluginSlug,
    onExecuteToneAction,
    onDecideToneApproval,
    onSubmitToneForm,
    onExportToneBlock,
    onToneFilterChanged,
    onOpenDeepLink,
) {
    ToneIrCallbacks(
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
}

@Composable
private fun PluginDetailSheetContent(
    plugin: DynamicPluginEntry,
    state: HubUiState,
    onExecuteToneAction: (slotId: String, pluginSlug: String?, actionUri: String, params: Map<String, String>) -> Unit,
    onSubmitToneForm: (slotId: String, pluginSlug: String?, actionUri: String?, values: Map<String, String>) -> Unit,
    onDecideToneApproval: (slotId: String, pluginSlug: String?, blockId: String, actionUri: String?, approve: Boolean, note: String?) -> Unit,
    onExportToneBlock: (slotId: String, blockId: String, format: String, paperSize: String) -> Unit,
    onToneFilterChanged: (slotId: String, blockId: String, activeFilters: Map<String, String>) -> Unit,
    onOpenDeepLink: (String) -> Unit,
    onRetryDynamicSlot: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenApprovalBanner: (String?) -> Unit,
    onDismissActionStatus: (String) -> Unit,
    onRefresh: () -> Unit,
) {
    val spacing = ToneTheme.spacing
    val pluginSlotIds = plugin.slots.mapTo(mutableSetOf()) { it.id }
    val matchingNative = state.nativeWidgets.filter { it.slot.id in pluginSlotIds }
    val matchingDynamic = state.dynamicSlots.filter { it.slot.id in pluginSlotIds }
    val matchingFallback = state.fallbackCards.filter { it.slot.id in pluginSlotIds }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(spacing.space3),
    ) {
        matchingNative.forEach { widget ->
            val callbacks = rememberHubToneIrCallbacks(
                slotId = widget.slot.id,
                pluginSlug = plugin.slug,
                onExecuteToneAction = onExecuteToneAction,
                onSubmitToneForm = onSubmitToneForm,
                onDecideToneApproval = onDecideToneApproval,
                onExportToneBlock = onExportToneBlock,
                onToneFilterChanged = onToneFilterChanged,
                onOpenDeepLink = onOpenDeepLink,
            )
            ToneIrDocumentRenderer(
                document = widget.document,
                callbacks = callbacks,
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

        matchingDynamic.forEach { item ->
            val callbacks = rememberHubToneIrCallbacks(
                slotId = item.slot.id,
                pluginSlug = item.pluginSlug,
                onExecuteToneAction = onExecuteToneAction,
                onSubmitToneForm = onSubmitToneForm,
                onDecideToneApproval = onDecideToneApproval,
                onExportToneBlock = onExportToneBlock,
                onToneFilterChanged = onToneFilterChanged,
                onOpenDeepLink = onOpenDeepLink,
            )
            DynamicToneIrSlotCard(
                slot = item.slot,
                loadState = item.loadState,
                fallback = item.fallback,
                safeEntryUrl = item.safeEntryUrl,
                onRetry = { onRetryDynamicSlot(item.slot.id) },
                onOpenExternalUrl = onOpenExternalUrl,
                callbacks = callbacks,
                actionStatus = state.actionStatusBySlotId[item.slot.id] ?: ToneIrActionStatus.Idle,
                onOpenApproval = onOpenApprovalBanner,
                onDismissActionStatus = { onDismissActionStatus(item.slot.id) },
            )
        }

        matchingFallback.forEach { card ->
            UiManifestSlotFallbackCard(
                slot = card.slot,
                fallback = card.fallback,
                safeEntryUrl = card.safeEntryUrl,
                onOpenExternalUrl = onOpenExternalUrl,
            )
        }

        if (matchingNative.isEmpty() && matchingDynamic.isEmpty() && matchingFallback.isEmpty()) {
            ToneEmptyState(
                title = "暂无可展示的移动端视图",
                description = "该扩展当前未提供移动端实时卡片，请在桌面端或浏览器中查看完整界面。",
            )
        }
    }
}

@Composable
private fun ConversationRowCard(
    conversation: ConversationSummary,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .semantics(mergeDescendants = true) { testTag = "hub_conv_${conversation.id}" }
            .clickable(role = Role.Button, onClick = onClick),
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
                    text = conversation.title.ifBlank { "未命名对话" },
                    color = colors.ink,
                    style = ToneTheme.typography.base,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val preview = conversation.lastMessagePreview?.takeIf { it.isNotBlank() }
                if (preview != null) {
                    ToneText(
                        text = preview,
                        color = colors.inkMuted,
                        style = ToneTheme.typography.caption,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            if (conversation.unreadCount > 0) {
                Spacer(modifier = Modifier.width(spacing.space3))
                ToneBadge(
                    label = conversation.unreadCount.toString(),
                    tone = ToneSemanticTone.Info,
                    tabular = true,
                )
            } else if (!conversation.updatedAt.isNullOrBlank()) {
                Spacer(modifier = Modifier.width(spacing.space3))
                ToneText(
                    text = conversation.updatedAt.orEmpty().take(10),
                    color = colors.inkFaint,
                    style = ToneTheme.typography.xs.tabularNums(),
                    maxLines = 1,
                )
            }
        }
    }
}
