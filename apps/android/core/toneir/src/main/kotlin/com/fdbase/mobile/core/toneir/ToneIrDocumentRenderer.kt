package com.fdbase.mobile.core.toneir

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.fdbase.mobile.core.common.ErrorLocale
import com.fdbase.mobile.core.common.ErrorRecoveryAction
import com.fdbase.mobile.core.common.HumanError
import com.fdbase.mobile.core.model.MobileFallbackMode
import com.fdbase.mobile.core.model.MobileFallbackPolicy
import com.fdbase.mobile.core.model.ToneIrDocument
import com.fdbase.mobile.core.model.ToneIrValidationResult
import com.fdbase.mobile.core.model.UiManifestSlot
import com.fdbase.mobile.core.tone.ToneButton
import com.fdbase.mobile.core.tone.ToneButtonVariant
import com.fdbase.mobile.core.tone.ToneCard
import com.fdbase.mobile.core.tone.ToneInlineBanner
import com.fdbase.mobile.core.tone.ToneSemanticTone
import com.fdbase.mobile.core.tone.ToneSpinner
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTheme

/**
 * Top-level entry point for rendering a validated L1 Tone IR document natively in Jetpack Compose.
 *
 * Always validates [document] via [validator] first; any invalid payload renders a calm
 * [ToneHumanErrorView] using [HumanError] and NEVER exposes raw exceptions or untrusted markup in L0.
 */
@Composable
fun ToneIrDocumentRenderer(
    document: ToneIrDocument,
    modifier: Modifier = Modifier,
    validator: ToneIrValidator = DefaultToneIrValidator,
    callbacks: ToneIrCallbacks = ToneIrCallbacks(),
    locale: ErrorLocale = ErrorLocale.ZH,
    onRetry: (() -> Unit)? = null,
) {
    val validation = remember(document, validator) { validator.validate(document) }
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    when (validation) {
        is ToneIrValidationResult.Invalid -> {
            val diagnosticSummary = validation.issues.joinToString("\n") { issue ->
                "${issue.code} @ ${issue.path}"
            }
            val humanError = HumanError(
                title = if (locale == ErrorLocale.ZH) "此视图暂时无法展示" else "Unable to display this view",
                message = if (locale == ErrorLocale.ZH) {
                    "视图内容未通过安全校验，已自动保护拦截。请稍后刷新或联系管理员。"
                } else {
                    "This view did not pass safety validation and was blocked. Refresh or contact your administrator."
                },
                recoveryAction = ErrorRecoveryAction.RETRY,
                diagnostic = diagnosticSummary,
            )
            ToneHumanErrorView(
                error = humanError,
                modifier = modifier,
                locale = locale,
                onAction = onRetry,
            )
        }

        is ToneIrValidationResult.Valid -> {
            val filterBus = remember(document) { ToneIrFilterBus() }
            CompositionLocalProvider(LocalToneIrFilterBus provides filterBus) {
                Column(
                    modifier = modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(spacing.sectionGap),
                ) {
                    val rootBlock = document.root
                    if (rootBlock != null) {
                        ToneIrBlockRenderer(block = rootBlock, callbacks = callbacks)
                    } else {
                        if (!document.title.isNullOrBlank() || !document.description.isNullOrBlank()) {
                            Column(verticalArrangement = Arrangement.spacedBy(spacing.space1_5)) {
                                if (!document.title.isNullOrBlank()) {
                                    ToneText(
                                        text = document.title.orEmpty(),
                                        color = colors.ink,
                                        style = ToneTheme.typography.xlPlus,
                                    )
                                }
                                if (!document.description.isNullOrBlank()) {
                                    ToneText(
                                        text = document.description.orEmpty(),
                                        color = colors.inkMuted,
                                        style = ToneTheme.typography.base,
                                    )
                                }
                            }
                        }
                        document.blocks.forEach { block ->
                            ToneIrBlockRenderer(block = block, callbacks = callbacks)
                        }
                    }
                }
            }
        }
    }
}

/**
 * Renders restrained execution feedback for interactive Tone IR callbacks (running, succeeded,
 * HITL approval pending, or calm L0 HumanError failure).
 */
@Composable
fun ToneIrActionStatusBanner(
    status: ToneIrActionStatus,
    modifier: Modifier = Modifier,
    locale: ErrorLocale = ErrorLocale.ZH,
    onOpenApproval: ((String?) -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    when (status) {
        ToneIrActionStatus.Idle -> Unit

        ToneIrActionStatus.Running -> {
            ToneCard(modifier = modifier.fillMaxWidth()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                ) {
                    ToneSpinner(
                        size = spacing.space4,
                        contentDescription = if (locale == ErrorLocale.ZH) "正在执行操作" else "Running action",
                    )
                    ToneText(
                        text = if (locale == ErrorLocale.ZH) "正在执行操作…" else "Running action…",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.sm,
                    )
                }
            }
        }

        is ToneIrActionStatus.Succeeded -> {
            ToneInlineBanner(
                title = if (locale == ErrorLocale.ZH) "操作已完成" else "Action completed",
                message = status.message,
                tone = ToneSemanticTone.Success,
                actionLabel = if (onDismiss != null) {
                    if (locale == ErrorLocale.ZH) "知道了" else "Dismiss"
                } else {
                    null
                },
                onAction = onDismiss,
                modifier = modifier,
            )
        }

        is ToneIrActionStatus.PendingApproval -> {
            ToneInlineBanner(
                title = if (locale == ErrorLocale.ZH) "已提交人工确认" else "Pending approval",
                message = status.message,
                tone = ToneSemanticTone.Warning,
                actionLabel = if (onOpenApproval != null) {
                    if (locale == ErrorLocale.ZH) "查看审批" else "Open approval"
                } else {
                    null
                },
                onAction = onOpenApproval?.let { handler -> { handler(status.approvalId) } },
                modifier = modifier,
            )
        }

        is ToneIrActionStatus.Failed -> {
            ToneHumanErrorView(
                error = status.error,
                modifier = modifier,
                locale = locale,
                onAction = onDismiss,
            )
        }
    }
}

/**
 * Pure native dynamic Tone IR slot container.
 *
 * Displays a calm loading card while fetching `tone_ir_endpoint`, renders validated `tone.blocks/v1`
 * natively when ready, and gracefully degrades to [UiManifestSlotFallbackCard] with a calm human
 * error hint + retry button on network/offline failure. Never embeds a WebView.
 */
@Composable
fun DynamicToneIrSlotCard(
    slot: UiManifestSlot,
    loadState: DynamicToneIrLoadState,
    fallback: MobileFallbackPolicy?,
    safeEntryUrl: String?,
    onRetry: () -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
    callbacks: ToneIrCallbacks = ToneIrCallbacks(),
    actionStatus: ToneIrActionStatus = ToneIrActionStatus.Idle,
    onOpenApproval: ((String?) -> Unit)? = null,
    onDismissActionStatus: (() -> Unit)? = null,
    locale: ErrorLocale = ErrorLocale.ZH,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(spacing.space3),
    ) {
        when (loadState) {
            DynamicToneIrLoadState.Loading -> {
                ToneCard(modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(spacing.space3),
                    ) {
                        ToneSpinner(
                            size = spacing.space4,
                            contentDescription = if (locale == ErrorLocale.ZH) "正在加载插件视图" else "Loading plugin view",
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(spacing.space1),
                        ) {
                            ToneText(
                                text = slot.displayTitle(preferZh = locale == ErrorLocale.ZH),
                                color = colors.ink,
                                style = ToneTheme.typography.base,
                            )
                            ToneText(
                                text = if (locale == ErrorLocale.ZH) "正在同步最新内容…" else "Syncing live content…",
                                color = colors.inkMuted,
                                style = ToneTheme.typography.caption,
                            )
                        }
                    }
                }
            }

            is DynamicToneIrLoadState.Ready -> {
                ToneIrDocumentRenderer(
                    document = loadState.document,
                    callbacks = callbacks,
                    locale = locale,
                    onRetry = onRetry,
                )
            }

            is DynamicToneIrLoadState.Failed -> {
                val effectiveFallback = fallback ?: MobileFallbackPolicy(
                    mode = MobileFallbackMode.SUMMARY_CARD,
                    titleZh = slot.titleZh ?: slot.title,
                    titleEn = slot.title,
                    hintZh = loadState.error.message,
                    hintEn = loadState.error.message,
                )
                UiManifestSlotFallbackCard(
                    slot = slot,
                    fallback = effectiveFallback,
                    safeEntryUrl = safeEntryUrl,
                    onOpenExternalUrl = onOpenExternalUrl,
                    locale = locale,
                    statusMessage = loadState.error.message,
                    onRetry = onRetry,
                )
            }
        }

        if (actionStatus != ToneIrActionStatus.Idle) {
            ToneIrActionStatusBanner(
                status = actionStatus,
                locale = locale,
                onOpenApproval = onOpenApproval,
                onDismiss = onDismissActionStatus,
            )
        }
    }
}

/**
 * Native Tone summary card for desktop-only L2/L3 `ui-manifest` slots declaring
 * `mobile_fallback.mode == "summary_card"` or `"link"`, and offline degradation for dynamic slots.
 *
 * Never embeds a WebView; offers a validated external open callback when [safeEntryUrl] is present
 * and an optional [onRetry] action for dynamic Tone IR endpoints.
 */
@Composable
fun UiManifestSlotFallbackCard(
    slot: UiManifestSlot,
    fallback: MobileFallbackPolicy,
    safeEntryUrl: String?,
    onOpenExternalUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
    locale: ErrorLocale = ErrorLocale.ZH,
    statusMessage: String? = null,
    onRetry: (() -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    val heading = if (locale == ErrorLocale.ZH) {
        fallback.titleZh ?: slot.titleZh ?: fallback.titleEn ?: slot.title
    } else {
        fallback.titleEn ?: slot.title
    }
    val hint = if (locale == ErrorLocale.ZH) {
        fallback.hintZh ?: fallback.hintEn ?: "当前功能可在桌面端或浏览器中使用完整视图。"
    } else {
        fallback.hintEn ?: fallback.hintZh ?: "This view is available on Desktop or Web."
    }
    val actionLabel = if (locale == ErrorLocale.ZH) {
        fallback.actionLabelZh ?: "在浏览器中打开"
    } else {
        fallback.actionLabelEn ?: "Open in Browser"
    }
    val retryLabel = if (locale == ErrorLocale.ZH) "重试加载" else "Retry"

    ToneCard(modifier = modifier.fillMaxWidth()) {
        ToneText(
            text = heading,
            color = colors.ink,
            style = ToneTheme.typography.lg,
        )
        Spacer(modifier = Modifier.height(spacing.space2))
        ToneText(
            text = hint,
            color = colors.inkSecondary,
            style = ToneTheme.typography.base,
        )
        if (!statusMessage.isNullOrBlank() && statusMessage != hint) {
            Spacer(modifier = Modifier.height(spacing.space2))
            ToneText(
                text = statusMessage,
                color = colors.inkMuted,
                style = ToneTheme.typography.caption,
            )
        }
        val hasOpenUrl = !safeEntryUrl.isNullOrBlank()
        if (onRetry != null || hasOpenUrl) {
            Spacer(modifier = Modifier.height(spacing.space4))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(spacing.space2),
            ) {
                if (onRetry != null) {
                    ToneButton(
                        label = retryLabel,
                        onClick = onRetry,
                        variant = ToneButtonVariant.Secondary,
                    )
                }
                if (hasOpenUrl) {
                    if (onRetry != null) {
                        Spacer(modifier = Modifier.width(spacing.space1))
                    }
                    ToneButton(
                        label = actionLabel,
                        onClick = { onOpenExternalUrl(safeEntryUrl.orEmpty()) },
                        variant = ToneButtonVariant.Secondary,
                    )
                }
            }
        }
    }
}

/**
 * Resolves a [UiManifestSlot] via [UiManifestMobileResolver] and renders native L1 Tone IR,
 * dynamic/compact Tone IR (`tone_ir_compact` / `tone_ir_endpoint` -> [DynamicToneIrSlotCard]
 * with graceful offline degradation to [UiManifestSlotFallbackCard]), static summary card,
 * or hides the slot cleanly. Symmetric with iOS `ToneIRSlotView`.
 */
@Composable
fun UiManifestSlotRenderer(
    slot: UiManifestSlot,
    onOpenExternalUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
    allowedEntryOrigins: List<String> = emptyList(),
    validator: ToneIrValidator = DefaultToneIrValidator,
    dynamicLoadState: DynamicToneIrLoadState? = null,
    onRetryDynamic: (() -> Unit)? = null,
    callbacks: ToneIrCallbacks = ToneIrCallbacks(),
    actionStatus: ToneIrActionStatus = ToneIrActionStatus.Idle,
    onOpenApproval: ((String?) -> Unit)? = null,
    onDismissActionStatus: (() -> Unit)? = null,
    locale: ErrorLocale = ErrorLocale.ZH,
) {
    val decision = remember(slot, allowedEntryOrigins, validator) {
        UiManifestMobileResolver.resolve(
            slot = slot,
            allowedEntryOrigins = allowedEntryOrigins,
            validator = validator,
        )
    }

    when (decision) {
        is UiManifestSlotDecision.RenderNativeL1 -> {
            ToneIrDocumentRenderer(
                document = decision.document,
                modifier = modifier,
                validator = validator,
                callbacks = callbacks,
                locale = locale,
                onRetry = onRetryDynamic,
            )
        }

        is UiManifestSlotDecision.RenderDynamicL1 -> {
            if (dynamicLoadState != null) {
                DynamicToneIrSlotCard(
                    slot = decision.slot,
                    loadState = dynamicLoadState,
                    fallback = decision.fallback,
                    safeEntryUrl = decision.safeEntryUrl,
                    onRetry = onRetryDynamic ?: {},
                    onOpenExternalUrl = onOpenExternalUrl,
                    modifier = modifier,
                    callbacks = callbacks,
                    actionStatus = actionStatus,
                    onOpenApproval = onOpenApproval,
                    onDismissActionStatus = onDismissActionStatus,
                    locale = locale,
                )
            } else {
                UiManifestSlotFallbackCard(
                    slot = decision.slot,
                    fallback = decision.fallback ?: MobileFallbackPolicy(mode = MobileFallbackMode.TONE_IR_COMPACT),
                    safeEntryUrl = decision.safeEntryUrl,
                    onOpenExternalUrl = onOpenExternalUrl,
                    modifier = modifier,
                    locale = locale,
                    onRetry = onRetryDynamic,
                )
            }
        }

        is UiManifestSlotDecision.RenderSummaryCard -> {
            if (!decision.toneIrEndpoint.isNullOrBlank() && dynamicLoadState != null) {
                DynamicToneIrSlotCard(
                    slot = decision.slot,
                    loadState = dynamicLoadState,
                    fallback = decision.fallback,
                    safeEntryUrl = decision.safeEntryUrl,
                    onRetry = onRetryDynamic ?: {},
                    onOpenExternalUrl = onOpenExternalUrl,
                    modifier = modifier,
                    callbacks = callbacks,
                    actionStatus = actionStatus,
                    onOpenApproval = onOpenApproval,
                    onDismissActionStatus = onDismissActionStatus,
                    locale = locale,
                )
            } else {
                UiManifestSlotFallbackCard(
                    slot = decision.slot,
                    fallback = decision.fallback,
                    safeEntryUrl = decision.safeEntryUrl,
                    onOpenExternalUrl = onOpenExternalUrl,
                    modifier = modifier,
                    locale = locale,
                    onRetry = onRetryDynamic,
                )
            }
        }

        UiManifestSlotDecision.HideSlot -> Unit

        is UiManifestSlotDecision.Rejected -> {
            val humanError = HumanError(
                title = if (locale == ErrorLocale.ZH) "此扩展视图暂不可用" else "Extension view unavailable",
                message = if (locale == ErrorLocale.ZH) {
                    "该扩展视图未通过移动端安全校验。"
                } else {
                    "This extension view did not pass mobile security checks."
                },
                recoveryAction = ErrorRecoveryAction.DISMISS,
                diagnostic = decision.reason,
            )
            ToneHumanErrorView(
                error = humanError,
                modifier = modifier,
                locale = locale,
            )
        }
    }
}
