package com.fdbase.mobile.feature.approvals

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.fdbase.mobile.core.model.ApprovalDecisionAction
import com.fdbase.mobile.core.model.ApprovalItem
import com.fdbase.mobile.core.model.ApprovalRiskLevel
import com.fdbase.mobile.core.model.ApprovalStatus
import com.fdbase.mobile.core.tone.ToneBadge
import com.fdbase.mobile.core.tone.ToneBottomSheet
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneChip
import com.fdbase.mobile.core.tone.ToneDivider
import com.fdbase.mobile.core.tone.ToneEmptyState
import com.fdbase.mobile.core.tone.ToneIconButton
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneL2Disclosure
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneSurface
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTextField
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.ToneTopBar
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.toneir.ToneHumanErrorView

@Composable
fun ApprovalsRoute(
    viewModel: ApprovalsViewModel,
    onPendingCountChanged: (Int) -> Unit,
    onRequestBiometric: (title: String, subtitle: String, onResult: (Boolean) -> Unit) -> Unit,
    onSessionExpired: () -> Unit,
    modifier: Modifier = Modifier,
    initialApprovalId: String? = null,
    onBackFromDeepLink: (() -> Unit)? = null,
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    val context = LocalContext.current

    LaunchedEffect(viewModel, initialApprovalId) {
        viewModel.loadApprovals()
        if (!initialApprovalId.isNullOrBlank()) {
            viewModel.openApprovalDetail(initialApprovalId)
        }
    }

    DisposableEffect(viewModel, initialApprovalId) {
        onDispose {
            val isConfigChange = context.findActivity()?.isChangingConfigurations == true
            if (!initialApprovalId.isNullOrBlank() && !isConfigChange) {
                viewModel.closeDetail()
            }
        }
    }

    LaunchedEffect(viewModel, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            viewModel.effects.collect { effect ->
                when (effect) {
                    is ApprovalsEffect.PendingCountChanged -> onPendingCountChanged(effect.count)
                    is ApprovalsEffect.RequestBiometricConfirmation -> {
                        onRequestBiometric(effect.title, effect.subtitle) { verified ->
                            viewModel.onBiometricVerificationResult(effect.action, verified)
                        }
                    }
                    ApprovalsEffect.SessionExpired -> onSessionExpired()
                }
            }
        }
    }

    val selected = state.selectedApproval
    if (selected != null) {
        ApprovalDetailScreen(
            state = state,
            approval = selected,
            onNavigateBack = {
                viewModel.closeDetail()
                onBackFromDeepLink?.invoke()
            },
            onNoteChanged = viewModel::onDecisionNoteChanged,
            onApprove = { viewModel.requestDecision(ApprovalDecisionAction.APPROVE) },
            onReject = { viewModel.requestDecision(ApprovalDecisionAction.REJECT) },
            onDismissBiometricFallback = viewModel::dismissBiometricFallback,
            onRetryBiometricFallback = viewModel::retryBiometricFromFallback,
            onClearError = viewModel::clearError,
            modifier = modifier,
        )
    } else {
        ApprovalsListScreen(
            state = state,
            onRefresh = { viewModel.loadApprovals() },
            onSelectFilter = viewModel::selectFilter,
            onOpenApproval = viewModel::openApprovalDetail,
            modifier = modifier,
        )
    }
}

@Composable
fun ApprovalsListScreen(
    state: ApprovalsUiState,
    onRefresh: () -> Unit,
    onSelectFilter: (ApprovalFilter) -> Unit,
    onOpenApproval: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg),
    ) {
        ToneTopBar(
            title = "审批",
            actions = {
                ToneIconButton(
                    onClick = onRefresh,
                    contentDescription = "刷新审批列表",
                    enabled = !state.isLoadingList,
                ) {
                    if (state.isLoadingList) {
                        ToneSpinner(size = spacing.space4, contentDescription = "正在加载")
                    } else {
                        ToneText(text = "↻", style = ToneTheme.typography.lg)
                    }
                }
            },
        )

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = spacing.space4, vertical = spacing.space2),
            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
        ) {
            ApprovalFilter.entries.forEach { filter ->
                ToneChip(
                    label = filter.label,
                    selected = state.filter == filter,
                    onClick = { onSelectFilter(filter) },
                    modifier = Modifier.semantics { testTag = "approval_filter_${filter.name.lowercase()}" },
                )
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = spacing.space4, vertical = spacing.space3),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            if (state.isOffline) {
                item(key = "offline_banner", contentType = "offline_banner") {
                    ToneInlineBanner(
                        title = "当前处于离线模式",
                        message = "可查阅已缓存的审批记录，联网后才可进行批准或拒绝操作。",
                        tone = ToneSemanticTone.Neutral,
                        actionLabel = "重试",
                        onAction = onRefresh,
                    )
                }
            }

            state.error?.let { humanError ->
                item(key = "error_view", contentType = "error_view") {
                    ToneHumanErrorView(
                        error = humanError,
                        onAction = onRefresh,
                    )
                }
            }

            if (state.items.isEmpty() && !state.isLoadingList && state.error == null) {
                item(key = "empty_approvals", contentType = "empty_state") {
                    ToneEmptyState(
                        title = if (state.filter == ApprovalFilter.PENDING) "暂无待处理审批" else "暂无相关审批记录",
                        description = "所有需要您确认的业务动作都会集中在这里。",
                    )
                }
            } else if (state.items.isNotEmpty()) {
                items(
                    items = state.items,
                    key = { it.id },
                    contentType = { "approval_card" },
                ) { item ->
                    ApprovalRowCard(
                        item = item,
                        onClick = { onOpenApproval(item.id) },
                    )
                }
            }
        }
    }
}

@Composable
private fun ApprovalRowCard(
    item: ApprovalItem,
    onClick: () -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    ToneCard(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = spacing.minTouchTarget)
            .semantics(mergeDescendants = true) { testTag = "approval_item_${item.id}" }
            .clickable(role = Role.Button, onClick = onClick),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space2)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                ToneText(
                    text = item.title,
                    color = colors.ink,
                    style = ToneTheme.typography.lg,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(modifier = Modifier.width(spacing.space2))
                ToneBadge(
                    label = riskLabel(item.riskLevel),
                    tone = riskTone(item.riskLevel),
                )
            }

            val formattedSummary = remember(item.contextSummary) {
                ApprovalContextFormatter.formatContextSummary(item.contextSummary)
            }
            if (formattedSummary.primarySummary.isNotBlank()) {
                ToneText(
                    text = formattedSummary.primarySummary,
                    color = colors.inkSecondary,
                    style = ToneTheme.typography.caption,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ToneText(
                    text = item.requestedByName?.takeIf { it.isNotBlank() }?.let { "发起人：$it" } ?: "工作区审批",
                    color = colors.inkMuted,
                    style = ToneTheme.typography.xs,
                )
                ToneBadge(
                    label = statusLabel(item.status),
                    tone = statusTone(item.status),
                )
            }
        }
    }
}

@Composable
private fun ApprovalDetailScreen(
    state: ApprovalsUiState,
    approval: ApprovalItem,
    onNavigateBack: () -> Unit,
    onNoteChanged: (String) -> Unit,
    onApprove: () -> Unit,
    onReject: () -> Unit,
    onDismissBiometricFallback: () -> Unit,
    onRetryBiometricFallback: () -> Unit,
    onClearError: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    var showRejectConfirmSheet by rememberSaveable(approval.id) { mutableStateOf(false) }
    val requiresRejectConfirmation = approval.riskLevel == ApprovalRiskLevel.L2 ||
        approval.riskLevel == ApprovalRiskLevel.L3

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.bg)
            .imePadding(),
    ) {
        ToneTopBar(
            title = "审批详情",
            navigationIcon = {
                ToneIconButton(
                    onClick = onNavigateBack,
                    contentDescription = "返回审批列表",
                ) {
                    ToneText(text = "←", style = ToneTheme.typography.lg)
                }
            },
        )

        state.feedbackMessage?.let { msg ->
            ToneInlineBanner(
                title = msg,
                tone = ToneSemanticTone.Success,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        if (state.isOffline) {
            ToneInlineBanner(
                title = "离线状态下仅支持只读查看",
                message = "审批拍板操作需要实时联网确认。",
                tone = ToneSemanticTone.Neutral,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        state.error?.let { humanError ->
            ToneHumanErrorView(
                error = humanError,
                onAction = onClearError,
                modifier = Modifier.padding(horizontal = spacing.space4, vertical = spacing.space2),
            )
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = spacing.space4, vertical = spacing.space4),
            verticalArrangement = Arrangement.spacedBy(spacing.space4),
        ) {
            // Elevated ApprovalActionCard (single Primary「批准」+ Danger outline「拒绝」)
            item(key = "approval_action_card", contentType = "approval_action_card") {
                val formattedSummary = remember(approval.contextSummary) {
                    ApprovalContextFormatter.formatContextSummary(approval.contextSummary)
                }
                val formattedParams = remember(approval.parameters) {
                    ApprovalContextFormatter.partitionParameters(approval.parameters)
                }
                val l2OverflowEntries = remember(formattedSummary, formattedParams) {
                    formattedSummary.l2OverflowEntries + formattedParams.l2OverflowEntries
                }
                ToneCard(
                    elevated = true,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ToneBadge(
                                label = riskLabel(approval.riskLevel),
                                tone = riskTone(approval.riskLevel),
                            )
                            ToneBadge(
                                label = statusLabel(approval.status),
                                tone = statusTone(approval.status),
                            )
                        }

                        ToneText(
                            text = approval.title,
                            color = colors.ink,
                            style = ToneTheme.typography.xl,
                        )

                        if (formattedSummary.primarySummary.isNotBlank()) {
                            ToneText(
                                text = formattedSummary.primarySummary,
                                color = colors.inkSecondary,
                                style = ToneTheme.typography.base,
                            )
                        }

                        if (approval.scope.isNotEmpty()) {
                            ToneDivider(subtle = true)
                            ToneText(
                                text = "影响范围",
                                color = colors.inkMuted,
                                style = ToneTheme.typography.xs,
                            )
                            approval.scope.forEach { entry ->
                                ToneText(
                                    text = "• $entry",
                                    color = colors.inkSecondary,
                                    style = ToneTheme.typography.sm,
                                )
                            }
                        }
                        if (formattedParams.l0Entries.isNotEmpty()) {
                            ToneDivider(subtle = true)
                            ToneText(
                                text = "关键参数",
                                color = colors.inkMuted,
                                style = ToneTheme.typography.xs,
                            )
                            formattedParams.l0Entries.forEach { entry ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    ToneText(
                                        text = entry.label,
                                        color = colors.inkMuted,
                                        style = ToneTheme.typography.sm,
                                    )
                                    Spacer(modifier = Modifier.width(spacing.space2))
                                    ToneText(
                                        text = entry.value,
                                        color = colors.ink,
                                        style = ToneTheme.typography.sm.tabularNums(),
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }

                        if (l2OverflowEntries.isNotEmpty()) {
                            ToneL2Disclosure(title = "查看完整上下文参数（${l2OverflowEntries.size} 项）") {
                                l2OverflowEntries.forEach { entry ->
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        ToneText(
                                            text = entry.label,
                                            color = colors.inkMuted,
                                            style = ToneTheme.typography.xs,
                                        )
                                        Spacer(modifier = Modifier.width(spacing.space2))
                                        ToneText(
                                            text = entry.value,
                                            color = colors.inkSecondary,
                                            style = ToneTheme.typography.code,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }

                        if (approval.status == ApprovalStatus.PENDING) {
                            ToneDivider(subtle = true)
                            ToneTextField(
                                value = state.decisionNote,
                                onValueChange = onNoteChanged,
                                label = "审批备注（选填）",
                                placeholder = "补充说明批准条件或拒绝原因",
                                singleLine = false,
                                maxLines = 3,
                                enabled = state.canDecideSelected,
                                modifier = Modifier.semantics { testTag = "approval_note_input" },
                            )

                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                            ) {
                                // Danger outline button for Reject (with L2/L3 secondary confirmation)
                                ToneButton(
                                    label = "拒绝",
                                    onClick = {
                                        if (requiresRejectConfirmation) {
                                            showRejectConfirmSheet = true
                                        } else {
                                            onReject()
                                        }
                                    },
                                    variant = ToneButtonVariant.DangerOutline,
                                    enabled = state.canDecideSelected,
                                    loading = state.submittingAction == ApprovalDecisionAction.REJECT,
                                    modifier = Modifier
                                        .weight(1f)
                                        .semantics { testTag = "approval_reject_btn" },
                                )

                                // Single Primary CTA for Approve
                                ToneButton(
                                    label = "批准",
                                    onClick = onApprove,
                                    variant = ToneButtonVariant.Primary,
                                    enabled = state.canDecideSelected,
                                    loading = state.submittingAction == ApprovalDecisionAction.APPROVE ||
                                        (state.isSubmittingDecision && state.submittingAction == null),
                                    modifier = Modifier
                                        .weight(1f)
                                        .semantics { testTag = "approval_approve_btn" },
                                )
                            }
                        }
                    }
                }
            }

            if (state.timeline.isNotEmpty()) {
                item(key = "timeline_header", contentType = "section_header") {
                    ToneText(
                        text = "审批记录",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.sm,
                    )
                }
                items(
                    items = state.timeline,
                    key = { it.id },
                    contentType = { "timeline_entry" },
                ) { entry ->
                    ToneCard(modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            ToneText(
                                text = entry.actorName,
                                color = colors.ink,
                                style = ToneTheme.typography.sm,
                            )
                            ToneText(
                                text = entry.createdAt.take(16).replace("T", " "),
                                color = colors.inkFaint,
                                style = ToneTheme.typography.xs.tabularNums(),
                            )
                        }
                        Spacer(modifier = Modifier.height(spacing.space1))
                        ToneText(
                            text = entry.event,
                            color = colors.inkSecondary,
                            style = ToneTheme.typography.caption,
                        )
                        entry.note?.takeIf { it.isNotBlank() }?.let { n ->
                            Spacer(modifier = Modifier.height(spacing.space1))
                            ToneText(
                                text = n,
                                color = colors.inkMuted,
                                style = ToneTheme.typography.caption,
                            )
                        }
                    }
                }
            }
        }
    }

    ToneBottomSheet(
        visible = showRejectConfirmSheet,
        onDismissRequest = { showRejectConfirmSheet = false },
        title = "确认拒绝此项操作？",
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
            ToneText(
                text = "该项属于${riskLabel(approval.riskLevel)}，拒绝后将中止关联任务执行，且该决策将被记录到审批审计日志。",
                color = colors.inkSecondary,
                style = ToneTheme.typography.base,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space3),
            ) {
                ToneButton(
                    label = "取消",
                    onClick = { showRejectConfirmSheet = false },
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier.weight(1f),
                )
                ToneButton(
                    label = "确认拒绝",
                    onClick = {
                        showRejectConfirmSheet = false
                        onReject()
                    },
                    variant = ToneButtonVariant.Danger,
                    modifier = Modifier
                        .weight(1f)
                        .semantics { testTag = "approval_reject_confirm_btn" },
                )
            }
        }
    }

    val biometricFallback = state.biometricFallbackAction
    ToneBottomSheet(
        visible = biometricFallback != null,
        onDismissRequest = onDismissBiometricFallback,
        title = "身份核验未完成",
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(spacing.space3)) {
            ToneText(
                text = "为保障审批安全，此操作必须通过设备生物识别或锁屏密码核验后方可执行。若当前设备未设置锁屏密码或生物识别，请先在系统安全设置中开启后再试。",
                color = colors.inkSecondary,
                style = ToneTheme.typography.base,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space3),
            ) {
                ToneButton(
                    label = "取消",
                    onClick = onDismissBiometricFallback,
                    variant = ToneButtonVariant.Secondary,
                    modifier = Modifier.weight(1f),
                )
                ToneButton(
                    label = "重新核验",
                    onClick = onRetryBiometricFallback,
                    variant = ToneButtonVariant.Primary,
                    modifier = Modifier
                        .weight(1f)
                        .semantics { testTag = "approval_biometric_retry_btn" },
                )
            }
        }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private fun riskLabel(level: ApprovalRiskLevel): String = when (level) {
    ApprovalRiskLevel.L0 -> "低风险"
    ApprovalRiskLevel.L1 -> "常规确认"
    ApprovalRiskLevel.L2 -> "重要操作"
    ApprovalRiskLevel.L3 -> "高风险操作"
}

private fun riskTone(level: ApprovalRiskLevel): ToneSemanticTone = when (level) {
    ApprovalRiskLevel.L0, ApprovalRiskLevel.L1 -> ToneSemanticTone.Neutral
    ApprovalRiskLevel.L2 -> ToneSemanticTone.Warning
    ApprovalRiskLevel.L3 -> ToneSemanticTone.Danger
}

private fun statusLabel(status: ApprovalStatus): String = when (status) {
    ApprovalStatus.PENDING -> "待处理"
    ApprovalStatus.APPROVED -> "已批准"
    ApprovalStatus.REJECTED -> "已拒绝"
    ApprovalStatus.CANCELLED -> "已撤销"
    ApprovalStatus.EXPIRED -> "已过期"
}

private fun statusTone(status: ApprovalStatus): ToneSemanticTone = when (status) {
    ApprovalStatus.PENDING -> ToneSemanticTone.Warning
    ApprovalStatus.APPROVED -> ToneSemanticTone.Success
    ApprovalStatus.REJECTED -> ToneSemanticTone.Danger
    ApprovalStatus.CANCELLED, ApprovalStatus.EXPIRED -> ToneSemanticTone.Neutral
}
