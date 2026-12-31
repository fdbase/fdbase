package com.fdbase.mobile.core.tone

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlinx.coroutines.delay

enum class ToneSemanticTone {
    Neutral,
    Info,
    Success,
    Warning,
    Danger,
    Ai,
}

/**
 * Interactive filter/choice pill chip with `>= 48.dp` touch target and solid polarity.
 */
@Composable
fun ToneChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    leadingContent: (@Composable () -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val shape = ToneTheme.shapes.pill
    val interactionSource = remember { MutableInteractionSource() }

    val containerColor = when {
        !enabled -> colors.bgDisabled
        selected -> colors.primary
        else -> colors.bgSurface
    }
    val textColor = when {
        !enabled -> colors.inkDisabled
        selected -> colors.inkOnPrimary
        else -> colors.ink
    }
    val borderColor = if (selected) colors.primary else colors.border

    Box(
        modifier = modifier
            .defaultMinSize(
                minWidth = spacing.minTouchTarget,
                minHeight = spacing.minTouchTarget,
            )
            .tonePressScale(
                interactionSource = interactionSource,
                pressedScale = ToneTheme.motion.pressScaleButton,
                enabled = enabled,
            )
            .semantics { this.selected = selected }
            .clickable(
                interactionSource = interactionSource,
                indication = TonePressIndication,
                enabled = enabled,
                role = Role.Button,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .clip(shape)
                .background(containerColor, shape)
                .border(1.dp, borderColor, shape)
                .padding(horizontal = spacing.space3, vertical = spacing.space1_5),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(spacing.inlineGap),
        ) {
            if (leadingContent != null) {
                leadingContent()
            }
            ToneText(
                text = label,
                color = textColor,
                style = ToneTheme.typography.xs,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Restrained architectural badge (`bgSubtle` + `1.dp` semantic hairline border + semantic ink).
 */
@Composable
fun ToneBadge(
    label: String,
    modifier: Modifier = Modifier,
    tone: ToneSemanticTone = ToneSemanticTone.Neutral,
    tabular: Boolean = false,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val shape = ToneTheme.shapes.pill

    val borderColor = semanticBorderColor(tone)
    val inkColor = semanticInkColor(tone)
    val style = if (tabular) ToneTheme.typography.xs.tabularNums() else ToneTheme.typography.xs

    Box(
        modifier = modifier
            .clip(shape)
            .background(colors.bgSubtle, shape)
            .border(1.dp, borderColor, shape)
            .padding(horizontal = spacing.space2, vertical = spacing.space0_5),
        contentAlignment = Alignment.Center,
    ) {
        ToneText(
            text = label,
            color = inkColor,
            style = style,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Restrained inline banner obeying P0-05:
 * - Solid neutral `bgSubtle` fill + `1.dp` semantic hairline border
 * - NEVER uses loud pink/yellow soft wash fills or 3dp thick left bars
 */
@Composable
fun ToneInlineBanner(
    title: String,
    modifier: Modifier = Modifier,
    message: String? = null,
    tone: ToneSemanticTone = ToneSemanticTone.Neutral,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val borderColor = semanticBorderColor(tone)
    val titleColor = semanticInkColor(tone)

    ToneSurface(
        modifier = modifier.fillMaxWidth(),
        color = colors.bgSubtle,
        contentColor = colors.ink,
        shape = ToneTheme.shapes.md,
        border = BorderStroke(1.dp, borderColor),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = spacing.space4, vertical = spacing.space3),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(spacing.space1),
            ) {
                ToneText(
                    text = title,
                    color = titleColor,
                    style = ToneTheme.typography.sm,
                )
                if (!message.isNullOrBlank()) {
                    ToneText(
                        text = message,
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.caption,
                    )
                }
            }
            if (!actionLabel.isNullOrBlank() && onAction != null) {
                ToneButton(
                    label = actionLabel,
                    onClick = onAction,
                    variant = ToneButtonVariant.Secondary,
                )
            }
        }
    }
}

/**
 * Calm neutral empty state prioritizing whitespace over chrome (P0-04).
 */
@Composable
fun ToneEmptyState(
    title: String,
    modifier: Modifier = Modifier,
    description: String? = null,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = spacing.space6, vertical = spacing.space8),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(spacing.space2),
    ) {
        ToneText(
            text = title,
            color = colors.ink,
            style = ToneTheme.typography.lg,
            textAlign = TextAlign.Center,
        )
        if (!description.isNullOrBlank()) {
            ToneText(
                text = description,
                color = colors.inkMuted,
                style = ToneTheme.typography.base,
                textAlign = TextAlign.Center,
            )
        }
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Spacer(modifier = Modifier.height(spacing.space2))
            ToneButton(
                label = actionLabel,
                onClick = onAction,
                variant = ToneButtonVariant.Secondary,
            )
        }
    }
}

/**
 * Collapsible L2 engineering disclosure drawer (P0-03 & RED-06).
 *
 * Houses technical diagnostics, advanced form fields, or protocol metadata so the L0
 * surface remains calm and jargon-free.
 */
@Composable
fun ToneL2Disclosure(
    title: String,
    modifier: Modifier = Modifier,
    initiallyExpanded: Boolean = false,
    expanded: Boolean? = null,
    onExpandedChange: ((Boolean) -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val motion = ToneTheme.motion
    var internalExpanded by remember(initiallyExpanded) { mutableStateOf(initiallyExpanded) }
    val isExpanded = expanded ?: internalExpanded
    val interactionSource = remember { MutableInteractionSource() }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(ToneTheme.shapes.md)
            .border(1.dp, colors.border, ToneTheme.shapes.md)
            .background(colors.bgSubtle, ToneTheme.shapes.md),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = spacing.minTouchTarget)
                .semantics {
                    stateDescription = if (isExpanded) "已展开" else "已折叠"
                }
                .clickable(
                    interactionSource = interactionSource,
                    indication = TonePressIndication,
                    role = Role.Button,
                    onClick = {
                        val next = !isExpanded
                        if (expanded == null) {
                            internalExpanded = next
                        }
                        onExpandedChange?.invoke(next)
                    },
                )
                .padding(horizontal = spacing.space3, vertical = spacing.space2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            ToneText(
                text = title,
                color = colors.inkSecondary,
                style = ToneTheme.typography.sm,
                modifier = Modifier.weight(1f),
            )
            Spacer(modifier = Modifier.width(spacing.space2))
            ToneText(
                text = if (isExpanded) "−" else "+",
                color = colors.inkMuted,
                style = ToneTheme.typography.lg,
            )
        }

        AnimatedVisibility(
            visible = isExpanded,
            enter = fadeIn(motion.fluidSpec()) + expandVertically(motion.fluidSpec()),
            exit = fadeOut(motion.snappySpec()) + shrinkVertically(motion.snappySpec()),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgRecessed)
                    .padding(spacing.space3),
                verticalArrangement = Arrangement.spacedBy(spacing.space2),
                content = content,
            )
        }
    }
}

/**
 * Calm solid-first bottom toast supporting P1-10 forgiveness ("直接执行 + 一键撤销").
 * Announces politely to TalkBack via [LiveRegionMode.Polite] and respects reduced motion.
 */
@Composable
fun ToneToast(
    visible: Boolean,
    message: String,
    modifier: Modifier = Modifier,
    tone: ToneSemanticTone = ToneSemanticTone.Neutral,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
    durationMillis: Long = 4_000L,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val motion = ToneTheme.motion
    val isDark = ToneTheme.isDark

    LaunchedEffect(visible, message, durationMillis) {
        if (visible && onDismiss != null && durationMillis > 0L) {
            delay(durationMillis)
            onDismiss()
        }
    }

    AnimatedVisibility(
        visible = visible,
        modifier = modifier,
        enter = fadeIn(motion.fluidSpec()) + slideInVertically(motion.fluidSpec()) { it / 2 },
        exit = fadeOut(motion.snappySpec()) + slideOutVertically(motion.snappySpec()) { it / 2 },
    ) {
        ToneSurface(
            modifier = Modifier
                .fillMaxWidth()
                .semantics { liveRegion = LiveRegionMode.Polite },
            color = colors.bgPopover,
            contentColor = colors.ink,
            shape = ToneTheme.shapes.lg,
            border = BorderStroke(1.dp, semanticBorderColor(tone)),
            topHighlightInDark = true,
            shadowElevation = if (isDark) 0.dp else ToneTokens.Elevation.popover.androidElevation,
            shadowColor = colors.ink.copy(alpha = ToneTokens.Elevation.popover.lightShadowAlpha),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = spacing.space4, vertical = spacing.space2),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(spacing.space3),
            ) {
                ToneText(
                    text = message,
                    color = colors.ink,
                    style = ToneTheme.typography.sm,
                    modifier = Modifier.weight(1f),
                )
                if (!actionLabel.isNullOrBlank() && onAction != null) {
                    ToneButton(
                        label = actionLabel,
                        onClick = {
                            onAction()
                            onDismiss?.invoke()
                        },
                        variant = ToneButtonVariant.Ghost,
                    )
                }
            }
        }
    }
}

@Immutable
data class ToneErrorUiModel(
    val title: String,
    val message: String,
    val actionLabel: String? = null,
    val diagnostic: String? = null,
    val fieldErrors: List<Pair<String, String>> = emptyList(),
)

/**
 * Calm error presenter enforcing RED-06:
 * - Renders only L0 human-readable [title], [message], optional field hints, and recovery CTA
 * - Technical [diagnostic] details are strictly hidden behind collapsible [ToneL2Disclosure]
 */
@Composable
fun ToneErrorView(
    title: String,
    message: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    diagnostic: String? = null,
    diagnosticTitle: String = "查看技术详情",
    fieldErrors: List<Pair<String, String>> = emptyList(),
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    ToneSurface(
        modifier = modifier.fillMaxWidth(),
        color = colors.bgSubtle,
        contentColor = colors.ink,
        shape = ToneTheme.shapes.lg,
        border = BorderStroke(1.dp, colors.dangerBorder),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(spacing.cardPadding),
            verticalArrangement = Arrangement.spacedBy(spacing.space3),
        ) {
            ToneText(
                text = title,
                color = colors.ink,
                style = ToneTheme.typography.lg,
            )
            ToneText(
                text = message,
                color = colors.inkSecondary,
                style = ToneTheme.typography.base,
            )

            if (fieldErrors.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(spacing.space1)) {
                    fieldErrors.forEach { (field, hint) ->
                        ToneText(
                            text = "$field: $hint",
                            color = colors.dangerInk,
                            style = ToneTheme.typography.sm,
                        )
                    }
                }
            }

            if (!actionLabel.isNullOrBlank() && onAction != null) {
                ToneButton(
                    label = actionLabel,
                    onClick = onAction,
                    variant = ToneButtonVariant.Secondary,
                )
            }

            if (!diagnostic.isNullOrBlank()) {
                ToneL2Disclosure(title = diagnosticTitle) {
                    ToneText(
                        text = diagnostic,
                        color = colors.inkMuted,
                        style = ToneTheme.typography.code,
                    )
                }
            }
        }
    }
}

@Composable
fun ToneErrorView(
    model: ToneErrorUiModel,
    modifier: Modifier = Modifier,
    onAction: (() -> Unit)? = null,
    diagnosticTitle: String = "查看技术详情",
) {
    ToneErrorView(
        title = model.title,
        message = model.message,
        modifier = modifier,
        actionLabel = model.actionLabel,
        onAction = onAction,
        diagnostic = model.diagnostic,
        diagnosticTitle = diagnosticTitle,
        fieldErrors = model.fieldErrors,
    )
}

/**
 * Explicit loading-only indicator (never used for idle decoration).
 * Respects [LocalToneReducedMotion]: renders a calm static partial arc when reduced motion is active.
 */
@Composable
fun ToneSpinner(
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
    strokeWidth: Dp = 2.dp,
    color: Color = Color.Unspecified,
    contentDescription: String = "加载中",
) {
    val colors = ToneTheme.colors
    val reducedMotion = ToneTheme.reducedMotion
    val resolvedColor = if (color != Color.Unspecified) color else colors.ink
    val trackColor = colors.border

    val startAngle = if (reducedMotion) {
        -90f
    } else {
        val transition = rememberInfiniteTransition(label = "toneSpinner")
        val angle by transition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 900, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "toneSpinnerAngle",
        )
        angle
    }

    Canvas(
        modifier = modifier
            .size(size)
            .semantics { this.contentDescription = contentDescription },
    ) {
        val strokePx = strokeWidth.toPx()
        drawArc(
            color = trackColor,
            startAngle = 0f,
            sweepAngle = 360f,
            useCenter = false,
            style = Stroke(width = strokePx, cap = StrokeCap.Round),
        )
        drawArc(
            color = resolvedColor,
            startAngle = startAngle,
            sweepAngle = 100f,
            useCenter = false,
            style = Stroke(width = strokePx, cap = StrokeCap.Round),
        )
    }
}

@Composable
private fun semanticBorderColor(tone: ToneSemanticTone): Color {
    val colors = ToneTheme.colors
    return when (tone) {
        ToneSemanticTone.Neutral -> colors.border
        ToneSemanticTone.Info -> colors.infoBorder
        ToneSemanticTone.Success -> colors.successBorder
        ToneSemanticTone.Warning -> colors.warningBorder
        ToneSemanticTone.Danger -> colors.dangerBorder
        ToneSemanticTone.Ai -> colors.aiBorder
    }
}

@Composable
private fun semanticInkColor(tone: ToneSemanticTone): Color {
    val colors = ToneTheme.colors
    return when (tone) {
        ToneSemanticTone.Neutral -> colors.ink
        ToneSemanticTone.Info -> colors.infoInk
        ToneSemanticTone.Success -> colors.successInk
        ToneSemanticTone.Warning -> colors.warningInk
        ToneSemanticTone.Danger -> colors.dangerInk
        ToneSemanticTone.Ai -> colors.aiInk
    }
}
