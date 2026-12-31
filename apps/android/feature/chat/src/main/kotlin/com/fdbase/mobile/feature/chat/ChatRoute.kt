package com.fdbase.mobile.feature.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.ChatMessageRole
import com.fdbase.mobile.core.model.ChatToolStepStatus
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneL2Disclosure
import com.fdbase.mobile.core.tone.ToneMarkdownText
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneSurface
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView
import com.fdbase.mobile.core.toneir.ToneIrActionStatus
import com.fdbase.mobile.core.toneir.ToneIrActionStatusBanner
import com.fdbase.mobile.core.toneir.ToneIrCallbacks
import com.fdbase.mobile.core.toneir.ToneIrDocumentRenderer

@Composable
fun ChatRoute(
    viewModel: ChatViewModel,
    onNavigateBack: () -> Unit,
    onSessionRevoked: () -> Unit,
    onOpenDeepLink: (String) -> Unit,
    modifier: Modifier = Modifier,
    conversationId: String? = null,
    onOpenApprovalDetail: (String?) -> Unit = {},
    onToneExport: ((blockId: String, format: String, paperSize: String) -> Unit)? = null,
    onToneFilterChange: ((blockId: String, activeFilters: Map<String, String>) -> Unit)? = null,
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current

    DisposableEffect(viewModel, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> viewModel.setForeground(true)
                Lifecycle.Event.ON_STOP -> viewModel.setForeground(false)
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    LaunchedEffect(viewModel, conversationId) {
        if (!conversationId.isNullOrBlank()) {
            viewModel.bindConversation(conversationId)
        } else {
            viewModel.loadMessages()
        }
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collect { effect ->
                when (effect) {
                    ChatEffect.SessionRevoked -> onSessionRevoked()
                    is ChatEffect.OpenDeepLink -> onOpenDeepLink(effect.uri)
                    is ChatEffect.OpenApprovalDetail -> onOpenApprovalDetail(effect.approvalId)
                }
            }
        }
    }

    ChatScreen(
        state = state,
        onNavigateBack = onNavigateBack,
        onComposerChanged = viewModel::onComposerInputChanged,
        onSendMessage = viewModel::sendMessage,
        onStopRun = viewModel::stopRun,
        onRetry = viewModel::loadMessages,
        onOpenDeepLink = viewModel::onOpenDeepLink,
        onOpenApprovalBanner = viewModel::onOpenApprovalFromBanner,
        onExecuteInlineAction = viewModel::executeInlineToneAction,
        onSubmitInlineForm = viewModel::submitInlineToneForm,
        onDecideInlineApproval = viewModel::decideInlineToneApproval,
        onExportInlineBlock = { messageId, blockId, format, paperSize ->
            viewModel.exportInlineToneBlock(messageId, blockId, format, paperSize)
            onToneExport?.invoke(blockId, format, paperSize)
        },
        onInlineFilterChange = { messageId, blockId, activeFilters ->
            viewModel.onInlineToneFilterChanged(messageId, blockId, activeFilters)
            onToneFilterChange?.invoke(blockId, activeFilters)
        },
        onDismissInlineActionStatus = viewModel::dismissInlineActionStatus,
        onSubmitClarification = viewModel::submitClarification,
        onDismissClarification = viewModel::dismissClarification,
        onPreserveClarificationDraft = viewModel::preserveClarificationDraft,
        modifier = modifier,
    )
}

@Composable
fun ChatScreen(
    state: ChatUiState,
    onNavigateBack: () -> Unit,
    onComposerChanged: (String) -> Unit,
    onSendMessage: () -> Unit,
    onStopRun: () -> Unit,
    onRetry: () -> Unit,
    onOpenDeepLink: (String) -> Unit,
    modifier: Modifier = Modifier,
    onOpenApprovalBanner: (String?) -> Unit = {},
    onExecuteInlineAction: (messageId: String, actionUri: String, params: Map<String, String>) -> Unit = { _, _, _ -> },
    onSubmitInlineForm: (messageId: String, actionUri: String?, values: Map<String, String>) -> Unit = { _, _, _ -> },
    onDecideInlineApproval: (messageId: String, blockId: String, actionUri: String?, approve: Boolean, note: String?) -> Unit = { _, _, _, _, _ -> },
    onExportInlineBlock: (messageId: String, blockId: String, format: String, paperSize: String) -> Unit = { _, _, _, _ -> },
    onInlineFilterChange: (messageId: String, blockId: String, activeFilters: Map<String, String>) -> Unit = { _, _, _ -> },
    onDismissInlineActionStatus: (String) -> Unit = {},
    onSubmitClarification: (selectedValues: List<String>, freeText: String) -> Unit = { _, _ -> },
    onDismissClarification: (uncommittedDraft: String) -> Unit = {},
    onPreserveClarificationDraft: (uncommittedDraft: String) -> Unit = {},
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val listState = rememberLazyListState()
    val isNearBottom by remember(listState) {
        derivedStateOf {
            val total = listState.layoutInfo.totalItemsCount
            if (total == 0) return@derivedStateOf true
            val lastVisibleIndex = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
            lastVisibleIndex >= total - 2
        }
    }
    val streamingLength = state.streamingTurn?.content?.length ?: 0
    val totalItemCount = state.messages.size +
        (if (state.streamingTurn != null) 1 else 0) +
        (if (state.activeClarification != null) 1 else 0)

    LaunchedEffect(totalItemCount) {
        if (totalItemCount > 0 && (isNearBottom || totalItemCount <= 2)) {
            listState.animateScrollToItem(totalItemCount - 1)
        }
    }

    LaunchedEffect(state.isStreaming, streamingLength) {
        if (state.isStreaming && isNearBottom && totalItemCount > 0) {
            listState.scrollToItem(totalItemCount - 1)
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg),
    ) {
        ToneTopBar(
            title = state.title,
            navigationIcon = {
                ToneIconButton(
                    onClick = onNavigateBack,
                    contentDescription = "返回对话列表",
                ) {
                    ToneText(text = "←", style = ToneTheme.typography.lg)
                }
            },
            actions = {},
        )

        if (state.isChatUnavailable) {
            ToneInlineBanner(
                title = "协作对话未在此工作区启用",
                message = "当前服务器尚未安装或启用协作对话组件，请联系管理员启用后再试。",
                tone = ToneSemanticTone.Neutral,
                actionLabel = "返回",
                onAction = onNavigateBack,
                modifier = Modifier
                    .padding(horizontal = spacing.space4, vertical = spacing.space2)
                    .semantics { testTag = "chat_unavailable_banner" },
            )
        } else if (state.isOffline) {
            ToneInlineBanner(
                title = "当前处于离线模式",
                message = "可浏览已缓存的历史消息；发送的新消息将暂存至待发队列，恢复联网后自动同步。",
                tone = ToneSemanticTone.Neutral,
                actionLabel = "重试",
                onAction = onRetry,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        state.error?.let { humanError ->
            ToneHumanErrorView(
                error = humanError,
                onAction = onRetry,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        val showAssistantSenderLabels = remember(state.messages) {
            shouldShowAssistantSenderLabels(state.messages)
        }
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(
                horizontal = spacing.space4,
                vertical = spacing.space4,
            ),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            if (state.messages.isEmpty() && state.streamingTurn == null && !state.isLoading) {
                item(key = "chat_empty", contentType = "empty") {
                    ToneEmptyState(
                        title = "开始新的协作对话",
                        description = "直接输入问题或指令，助手会结合工作区资料给出回答。",
                    )
                }
            } else {
                items(
                    items = state.messages,
                    key = { it.sendKey },
                    contentType = { it.message.role.name },
                ) { item ->
                    ChatMessageItemView(
                        item = item,
                        senderLabel = resolveAssistantSenderLabel(item.message, showAssistantSenderLabels),
                        actionStatus = state.actionStatusByMessageId[item.message.id] ?: ToneIrActionStatus.Idle,
                        onOpenDeepLink = onOpenDeepLink,
                        onOpenApprovalBanner = onOpenApprovalBanner,
                        onExecuteAction = { uri, params -> onExecuteInlineAction(item.message.id, uri, params) },
                        onSubmitForm = { uri, values -> onSubmitInlineForm(item.message.id, uri, values) },
                        onDecideApproval = { blockId, uri, approve, note ->
                            onDecideInlineApproval(item.message.id, blockId, uri, approve, note)
                        },
                        onExport = { blockId, format, paperSize ->
                            onExportInlineBlock(item.message.id, blockId, format, paperSize)
                        },
                        onFilterChange = { blockId, activeFilters ->
                            onInlineFilterChange(item.message.id, blockId, activeFilters)
                        },
                        onDismissActionStatus = { onDismissInlineActionStatus(item.message.id) },
                    )
                }

                state.streamingTurn?.let { turn ->
                    item(
                        key = "streaming_turn_${turn.messageId}",
                        contentType = "streaming_assistant",
                    ) {
                        StreamingTurnItemView(
                            turn = turn,
                            onOpenDeepLink = onOpenDeepLink,
                        )
                    }
                }

                state.activeClarification?.let { clarify ->
                    item(
                        key = "clarification_${clarify.questionId}",
                        contentType = "clarification_card",
                    ) {
                        ClarificationCard(
                            clarification = clarify,
                            onSubmit = onSubmitClarification,
                            onDismiss = onDismissClarification,
                            onPreserveDraftOnDispose = onPreserveClarificationDraft,
                        )
                    }
                }
            }
        }

        if (state.steerQueueDepth > 0 && state.supportsSteerClarify) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgSurface)
                    .padding(horizontal = spacing.space4, vertical = spacing.space1),
                horizontalArrangement = Arrangement.Start,
            ) {
                ToneBadge(
                    label = "已排队 ${state.steerQueueDepth} 条追问",
                    tone = ToneSemanticTone.Ai,
                    tabular = true,
                    modifier = Modifier.semantics { testTag = "chat_steer_queue_badge" },
                )
            }
        }

        // Composer bar with unified navigation bar + IME insets (never double padding)
        ToneDivider()
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.bgSurface)
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = spacing.space3, vertical = spacing.space2),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
        ) {
            val composerPlaceholder = when {
                state.isOffline -> "离线输入消息，联网后自动发送…"
                state.isStreaming && state.supportsSteerClarify -> "运行中可输入追问或纠偏…"
                else -> "输入消息…"
            }
            ToneTextField(
                value = state.composerInput,
                onValueChange = onComposerChanged,
                placeholder = composerPlaceholder,
                singleLine = false,
                maxLines = 4,
                enabled = (!state.isOffline || state.conversationId.isNotBlank()) && !state.sessionRevoked && !state.isChatUnavailable,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                onSubmit = {
                    if (state.canSendOrSteer) onSendMessage()
                },
                modifier = Modifier
                    .weight(1f)
                    .semantics { testTag = "chat_input" },
            )

            if (state.isStreaming) {
                if (state.supportsSteerClarify && !state.isOffline) {
                    ToneButton(
                        label = "追问",
                        onClick = onSendMessage,
                        variant = ToneButtonVariant.Primary,
                        enabled = state.canSteer,
                        modifier = Modifier.semantics { testTag = "chat_steer_btn" },
                    )
                }
                ToneButton(
                    label = "停止",
                    onClick = onStopRun,
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier.semantics { testTag = "chat_stop_btn" },
                )
            } else {
                ToneButton(
                    label = "发送",
                    onClick = onSendMessage,
                    variant = ToneButtonVariant.Primary,
                    enabled = state.canSend,
                    loading = state.isSending,
                    modifier = Modifier.semantics { testTag = "chat_send_btn" },
                )
            }
        }
    }
}

@Composable
private fun StreamingTurnItemView(
    turn: StreamingTurnUiState,
    onOpenDeepLink: (String) -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val uriHandler = LocalUriHandler.current
    val handleMarkdownLink: (String) -> Unit = remember(onOpenDeepLink, uriHandler) {
        { url ->
            val trimmed = url.trim()
            if (trimmed.startsWith("fdb://", ignoreCase = true) ||
                trimmed.startsWith("ontology://", ignoreCase = true) ||
                trimmed.startsWith("action://", ignoreCase = true)
            ) {
                onOpenDeepLink(trimmed)
            } else if (trimmed.startsWith("https://", ignoreCase = true) ||
                trimmed.startsWith("http://", ignoreCase = true) ||
                trimmed.startsWith("mailto:", ignoreCase = true)
            ) {
                runCatching { uriHandler.openUri(trimmed) }
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .semantics { testTag = "chat_streaming_turn" },
        verticalArrangement = Arrangement.spacedBy(spacing.space2),
    ) {
        val l0Summary = turn.l0ToolSummary
        if (l0Summary != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                if (turn.toolSteps.any { it.status == ChatToolStepStatus.RUNNING }) {
                    ToneSpinner(size = spacing.space3, contentDescription = "正在查阅资料")
                }
                ToneBadge(
                    label = l0Summary,
                    tone = ToneSemanticTone.Neutral,
                    tabular = true,
                )
            }

            ToneL2Disclosure(title = "查看执行过程") {
                turn.toolSteps.forEach { step ->
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space1)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            ToneText(
                                text = step.humanSummary,
                                color = colors.inkSecondary,
                                style = ToneTheme.typography.sm,
                                modifier = Modifier.weight(1f),
                            )
                            val duration = step.durationMs
                            if (duration != null) {
                                Spacer(modifier = Modifier.width(spacing.space2))
                                ToneText(
                                    text = "${duration}ms",
                                    color = colors.inkFaint,
                                    style = ToneTheme.typography.xs.tabularNums(),
                                )
                            }
                        }
                        ToneText(
                            text = "${step.toolName} (${step.status.name.lowercase()})",
                            color = colors.inkMuted,
                            style = ToneTheme.typography.code,
                        )
                    }
                }
            }
        }

        if (!turn.thinking.isNullOrBlank()) {
            ToneL2Disclosure(title = "查看思考过程") {
                ToneText(
                    text = turn.thinking,
                    color = colors.inkMuted,
                    style = ToneTheme.typography.caption,
                )
            }
        }

        ToneSurface(
            color = colors.bgCard,
            contentColor = colors.ink,
            shape = ToneTheme.shapes.lg,
            border = BorderStroke(1.dp, colors.border),
            topHighlightInDark = true,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(spacing.space4),
                verticalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                // Render immutable closed Markdown blocks independently of the active trailing block
                turn.closedMarkdownBlocks.forEach { block ->
                    if (block.isNotBlank()) {
                        ToneMarkdownText(
                            markdown = block,
                            color = colors.ink,
                            baseStyle = ToneTheme.typography.base,
                            onLinkClick = handleMarkdownLink,
                        )
                    }
                }
                if (turn.activeMarkdownBlock.isNotEmpty()) {
                    ToneMarkdownText(
                        markdown = turn.activeMarkdownBlock,
                        color = colors.ink,
                        baseStyle = ToneTheme.typography.base,
                        onLinkClick = handleMarkdownLink,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    ToneSpinner(size = spacing.space3, contentDescription = "正在生成回复")
                    ToneText(
                        text = "正在生成…",
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs,
                    )
                }
            }
        }
    }
}

@Composable
private fun ChatMessageItemView(
    item: ChatMessageUiItem,
    senderLabel: String?,
    actionStatus: ToneIrActionStatus,
    onOpenDeepLink: (String) -> Unit,
    onOpenApprovalBanner: (String?) -> Unit,
    onExecuteAction: (String, Map<String, String>) -> Unit,
    onSubmitForm: (String?, Map<String, String>) -> Unit,
    onDecideApproval: (String, String?, Boolean, String?) -> Unit,
    onExport: (blockId: String, format: String, paperSize: String) -> Unit,
    onFilterChange: (blockId: String, activeFilters: Map<String, String>) -> Unit,
    onDismissActionStatus: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val uriHandler = LocalUriHandler.current
    val handleMarkdownLink: (String) -> Unit = remember(onOpenDeepLink, onExecuteAction, uriHandler) {
        { url ->
            val trimmed = url.trim()
            when {
                trimmed.startsWith("action://", ignoreCase = true) -> {
                    onExecuteAction(trimmed, emptyMap())
                }
                trimmed.startsWith("fdb://", ignoreCase = true) ||
                    trimmed.startsWith("ontology://", ignoreCase = true) -> {
                    onOpenDeepLink(trimmed)
                }
                trimmed.startsWith("https://", ignoreCase = true) ||
                    trimmed.startsWith("http://", ignoreCase = true) ||
                    trimmed.startsWith("mailto:", ignoreCase = true) -> {
                    runCatching { uriHandler.openUri(trimmed) }
                }
            }
        }
    }
    val toneIrCallbacks = remember(
        onExecuteAction,
        onDecideApproval,
        onSubmitForm,
        onOpenDeepLink,
        onExport,
        onFilterChange,
    ) {
        ToneIrCallbacks(
            onAction = onExecuteAction,
            onApprove = { blockId, actionUri, note ->
                onDecideApproval(blockId, actionUri, true, note)
            },
            onReject = { blockId, actionUri, note ->
                onDecideApproval(blockId, actionUri, false, note)
            },
            onFormSubmit = { _, actionUri, values ->
                onSubmitForm(actionUri, values)
            },
            onOpenDeepLink = onOpenDeepLink,
            onExport = onExport,
            onFilterChange = onFilterChange,
        )
    }
    val msg = item.message
    val isUser = msg.role == ChatMessageRole.USER

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
        verticalArrangement = Arrangement.spacedBy(spacing.space2),
    ) {
        if (isUser) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(spacing.space1),
            ) {
                ToneSurface(
                    color = colors.bgRecessed,
                    contentColor = colors.ink,
                    shape = ToneTheme.shapes.lg,
                    border = BorderStroke(1.dp, colors.border),
                    modifier = Modifier.fillMaxWidth(0.86f),
                ) {
                    ToneMarkdownText(
                        markdown = msg.content,
                        color = colors.ink,
                        baseStyle = ToneTheme.typography.base,
                        onLinkClick = handleMarkdownLink,
                        modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space3),
                    )
                }
                if (item.isPendingOutbox) {
                    ToneBadge(
                        label = "待联网发送",
                        tone = ToneSemanticTone.Neutral,
                        modifier = Modifier.semantics { testTag = "chat_pending_outbox_badge" },
                    )
                }
            }
        } else {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                if (!senderLabel.isNullOrBlank()) {
                    ToneText(
                        text = senderLabel,
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs,
                        modifier = Modifier
                            .padding(start = spacing.space1)
                            .semantics { testTag = "chat_sender_label_${msg.id}" },
                    )
                }
                // Aggregated L0 human summary for tool steps + L2 engineering disclosure
                val l0Summary = item.l0ToolSummary
                if (l0Summary != null) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                    ) {
                        if (msg.isStreaming && msg.toolSteps.any { it.status == ChatToolStepStatus.RUNNING }) {
                            ToneSpinner(size = spacing.space3, contentDescription = "正在查阅资料")
                        }
                        ToneBadge(
                            label = l0Summary,
                            tone = ToneSemanticTone.Neutral,
                            tabular = true,
                        )
                    }

                    ToneL2Disclosure(title = "查看执行过程") {
                        msg.toolSteps.forEach { step ->
                            Column(verticalArrangement = Arrangement.spacedBy(spacing.space1)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    ToneText(
                                        text = step.humanSummary,
                                        color = colors.inkSecondary,
                                        style = ToneTheme.typography.sm,
                                        modifier = Modifier.weight(1f),
                                    )
                                    val duration = step.durationMs
                                    if (duration != null) {
                                        Spacer(modifier = Modifier.width(spacing.space2))
                                        ToneText(
                                            text = "${duration}ms",
                                            color = colors.inkFaint,
                                            style = ToneTheme.typography.xs.tabularNums(),
                                        )
                                    }
                                }
                                ToneText(
                                    text = "${step.toolName} (${step.status.name.lowercase()})",
                                    color = colors.inkMuted,
                                    style = ToneTheme.typography.code,
                                )
                                step.outputPreview?.takeIf { it.isNotBlank() }?.let { out ->
                                    ToneText(
                                        text = out,
                                        color = colors.inkMuted,
                                        style = ToneTheme.typography.code,
                                    )
                                }
                            }
                        }
                    }
                }

                if (!msg.thinking.isNullOrBlank()) {
                    ToneL2Disclosure(title = "查看思考过程") {
                        ToneText(
                            text = msg.thinking.orEmpty(),
                            color = colors.inkMuted,
                            style = ToneTheme.typography.caption,
                        )
                    }
                }

                if (msg.content.isNotEmpty() || msg.isStreaming) {
                    ToneSurface(
                        color = colors.bgCard,
                        contentColor = colors.ink,
                        shape = ToneTheme.shapes.lg,
                        border = BorderStroke(1.dp, colors.border),
                        topHighlightInDark = true,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier.padding(spacing.space4),
                            verticalArrangement = Arrangement.spacedBy(spacing.space2),
                        ) {
                            if (msg.content.isNotEmpty()) {
                                ToneMarkdownText(
                                    markdown = msg.content,
                                    color = colors.ink,
                                    baseStyle = ToneTheme.typography.base,
                                    onLinkClick = handleMarkdownLink,
                                )
                            }
                            if (msg.isStreaming) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                                ) {
                                    ToneSpinner(size = spacing.space3, contentDescription = "正在生成回复")
                                    ToneText(
                                        text = "正在生成…",
                                        color = colors.inkMuted,
                                        style = ToneTheme.typography.xs,
                                    )
                                }
                            }
                        }
                    }
                }

                item.inlineToneIr?.let { doc ->
                    Spacer(modifier = Modifier.height(spacing.space1))
                    ToneIrDocumentRenderer(
                        document = doc,
                        callbacks = toneIrCallbacks,
                    )
                    if (actionStatus != ToneIrActionStatus.Idle) {
                        Spacer(modifier = Modifier.height(spacing.space2))
                        ToneIrActionStatusBanner(
                            status = actionStatus,
                            onOpenApproval = onOpenApprovalBanner,
                            onDismiss = onDismissActionStatus,
                        )
                    }
                }
            }
        }
    }
}
