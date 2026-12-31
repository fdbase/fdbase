package com.fdbase.mobile.core.tone

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * Edge-to-edge solid top bar (`statusBarsPadding()` + `52.dp` height + `1.dp` bottom hairline).
 */
@Composable
fun ToneTopBar(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    navigationIcon: (@Composable () -> Unit)? = null,
    actions: (@Composable RowScope.() -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.bg)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = spacing.mobileHeaderHeight)
                .padding(horizontal = spacing.space3, vertical = spacing.space1),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (navigationIcon != null) {
                navigationIcon()
                Spacer(modifier = Modifier.width(spacing.space1))
            }
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = spacing.space1),
            ) {
                ToneText(
                    text = title,
                    color = colors.ink,
                    style = ToneTheme.typography.lg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!subtitle.isNullOrBlank()) {
                    ToneText(
                        text = subtitle,
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (actions != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(spacing.space1),
                    content = actions,
                )
            }
        }
        ToneDivider()
    }
}

@Immutable
data class ToneBottomBarItem(
    val id: String,
    val label: String,
    val badgeCount: Int = 0,
    val icon: (@Composable (selected: Boolean) -> Unit)? = null,
)

/**
 * Solid-first edge-to-edge bottom navigation bar (`navigationBarsPadding()`, solid `bgSurface`,
 * `56.dp` bar height, `>= 48.dp` item touch targets).
 */
@Composable
fun ToneBottomBar(
    items: List<ToneBottomBarItem>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.bgSurface)
            .navigationBarsPadding(),
    ) {
        ToneDivider()
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = spacing.mobileTabBarHeight)
                .padding(horizontal = spacing.space2, vertical = spacing.space1),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            items.forEachIndexed { index, item ->
                val isSelected = index == selectedIndex
                val interactionSource = remember(item.id) { MutableInteractionSource() }
                val tint = if (isSelected) colors.ink else colors.inkMuted
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .defaultMinSize(
                            minWidth = spacing.minTouchTarget,
                            minHeight = spacing.minTouchTarget,
                        )
                        .clip(ToneTheme.shapes.md)
                        .semantics(mergeDescendants = true) {
                            selected = isSelected
                        }
                        .clickable(
                            interactionSource = interactionSource,
                            indication = TonePressIndication,
                            role = Role.Tab,
                            onClick = { onSelect(index) },
                        )
                        .padding(horizontal = spacing.space1, vertical = spacing.space1),
                    contentAlignment = Alignment.Center,
                ) {
                    CompositionLocalProvider(LocalToneContentColor provides tint) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(spacing.space0_5),
                        ) {
                            if (item.icon != null) {
                                item.icon.invoke(isSelected)
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(spacing.space1),
                            ) {
                                ToneText(
                                    text = item.label,
                                    color = tint,
                                    style = ToneTheme.typography.xs,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (item.badgeCount > 0) {
                                    ToneBadge(
                                        label = item.badgeCount.toString(),
                                        tone = ToneSemanticTone.Neutral,
                                        tabular = true,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Pure Foundation vertical navigation rail for tablet & foldable viewports (`>= 600.dp`).
 *
 * Provides vertical destinations, unread count badges, `>= 48.dp` minimum touch targets,
 * and accessibility `selected` semantics aligned with [ToneBottomBar].
 */
@Composable
fun ToneNavigationRail(
    items: List<ToneBottomBarItem>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing

    Row(
        modifier = modifier
            .fillMaxHeight()
            .background(colors.bgSidebar),
    ) {
        Column(
            modifier = Modifier
                .fillMaxHeight()
                .width(80.dp)
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = spacing.space2, vertical = spacing.space3),
            verticalArrangement = Arrangement.spacedBy(spacing.space2),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            items.forEachIndexed { index, item ->
                val isSelected = index == selectedIndex
                val interactionSource = remember(item.id) { MutableInteractionSource() }
                val tint = if (isSelected) colors.ink else colors.inkMuted
                val itemBg = if (isSelected) colors.bgSelected else colors.bgSidebar
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .defaultMinSize(
                            minWidth = spacing.minTouchTarget,
                            minHeight = spacing.minTouchTarget,
                        )
                        .clip(ToneTheme.shapes.md)
                        .background(itemBg, ToneTheme.shapes.md)
                        .semantics(mergeDescendants = true) {
                            selected = isSelected
                        }
                        .clickable(
                            interactionSource = interactionSource,
                            indication = TonePressIndication,
                            role = Role.Tab,
                            onClick = { onSelect(index) },
                        )
                        .padding(horizontal = spacing.space1, vertical = spacing.space2),
                    contentAlignment = Alignment.Center,
                ) {
                    CompositionLocalProvider(LocalToneContentColor provides tint) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(spacing.space1),
                        ) {
                            if (item.icon != null) {
                                item.icon.invoke(isSelected)
                            }
                            ToneText(
                                text = item.label,
                                color = tint,
                                style = ToneTheme.typography.xs,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (item.badgeCount > 0) {
                                ToneBadge(
                                    label = item.badgeCount.toString(),
                                    tone = ToneSemanticTone.Neutral,
                                    tabular = true,
                                )
                            }
                        }
                    }
                }
            }
        }
        Box(
            modifier = Modifier
                .fillMaxHeight()
                .width(1.dp)
                .background(colors.border),
        )
    }
}

/**
 * Pure Foundation modal bottom sheet (`bgPopover` solid surface, `scrim` backdrop,
 * top-only G² continuous superellipse corners, `36×4dp` drag handle, smooth `Animatable`
 * swipe-to-dismiss rebound, `MutableTransitionState` enter/exit transitions within `<= 300ms`,
 * accessibility dismiss semantics, `statusBarsPadding()` top breathing room, tablet `640.dp`
 * max width, `navigationBarsPadding()` + `imePadding()`).
 */
@Composable
fun ToneBottomSheet(
    visible: Boolean,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    title: String? = null,
    showCloseButton: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val transitionState = remember { MutableTransitionState(false) }
    transitionState.targetState = visible
    if (!transitionState.currentState && !transitionState.targetState) {
        return
    }

    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val motion = ToneTheme.motion
    val scope = rememberCoroutineScope()
    val dragOffsetPx = remember { Animatable(0f) }
    val currentVisible by rememberUpdatedState(visible)

    LaunchedEffect(visible) {
        if (visible) {
            dragOffsetPx.snapTo(0f)
        }
    }

    val sheetShape = remember {
        ToneSquircleShape(
            radius = ToneTokens.Radii.xl,
            smoothing = ToneTokens.CORNER_SMOOTHING,
            topOnly = true,
        )
    }

    Dialog(
        onDismissRequest = onDismissRequest,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        Box(
            modifier = Modifier.fillMaxSize(),
            contentAlignment = Alignment.BottomCenter,
        ) {
            AnimatedVisibility(
                visibleState = transitionState,
                enter = fadeIn(motion.fluidSpec()),
                exit = fadeOut(motion.snappySpec()),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(colors.scrim)
                        .semantics {
                            contentDescription = "关闭底部面板"
                            dismiss(label = "关闭底部面板") {
                                onDismissRequest()
                                true
                            }
                        }
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClickLabel = "关闭底部面板",
                            onClick = onDismissRequest,
                        ),
                )
            }

            AnimatedVisibility(
                visibleState = transitionState,
                enter = fadeIn(motion.fluidSpec()) + slideInVertically(motion.fluidSpec()) { it / 2 },
                exit = fadeOut(motion.snappySpec()) + slideOutVertically(motion.snappySpec()) { it / 2 },
                modifier = Modifier
                    .statusBarsPadding()
                    .padding(top = spacing.space4),
            ) {
                Column(
                    modifier = modifier
                        .widthIn(max = 640.dp)
                        .fillMaxWidth()
                        .offset { IntOffset(0, dragOffsetPx.value.roundToInt().coerceAtLeast(0)) }
                        .clip(sheetShape)
                        .background(colors.bgPopover, sheetShape)
                        .semantics {
                            dismiss(label = "关闭底部面板") {
                                onDismissRequest()
                                true
                            }
                        }
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = {},
                        )
                        .draggable(
                            orientation = Orientation.Vertical,
                            state = rememberDraggableState { delta ->
                                scope.launch {
                                    dragOffsetPx.snapTo((dragOffsetPx.value + delta).coerceAtLeast(0f))
                                }
                            },
                            onDragStopped = { velocity ->
                                if (dragOffsetPx.value > 140f || velocity > 900f) {
                                    onDismissRequest()
                                    scope.launch {
                                        delay(32L)
                                        if (currentVisible && dragOffsetPx.value > 0f) {
                                            dragOffsetPx.animateTo(
                                                targetValue = 0f,
                                                animationSpec = motion.snappySpec(),
                                            )
                                        }
                                    }
                                } else {
                                    scope.launch {
                                        dragOffsetPx.animateTo(
                                            targetValue = 0f,
                                            animationSpec = motion.snappySpec(),
                                        )
                                    }
                                }
                            },
                        )
                        .navigationBarsPadding()
                        .imePadding()
                        .padding(bottom = spacing.space4),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .defaultMinSize(minHeight = spacing.minTouchTarget)
                            .semantics {
                                contentDescription = "关闭面板手柄"
                                dismiss(label = "关闭底部面板") {
                                    onDismissRequest()
                                    true
                                }
                            }
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                role = Role.Button,
                                onClickLabel = "关闭底部面板",
                                onClick = onDismissRequest,
                            )
                            .padding(top = spacing.space3, bottom = spacing.space2),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(
                                    width = spacing.sheetHandleWidth,
                                    height = spacing.sheetHandleHeight,
                                )
                                .clip(ToneTheme.shapes.pill)
                                .background(colors.borderStrong),
                        )
                        if (title.isNullOrBlank() && showCloseButton) {
                            ToneIconButton(
                                onClick = onDismissRequest,
                                contentDescription = "关闭",
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .padding(end = spacing.space2),
                            ) {
                                SheetCloseIcon()
                            }
                        }
                    }

                    if (!title.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(
                                    start = spacing.space5,
                                    end = spacing.space2,
                                    top = spacing.space1,
                                    bottom = spacing.space2,
                                ),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(spacing.space2),
                        ) {
                            ToneText(
                                text = title,
                                color = colors.ink,
                                style = ToneTheme.typography.lg,
                                modifier = Modifier.weight(1f),
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (showCloseButton) {
                                ToneIconButton(
                                    onClick = onDismissRequest,
                                    contentDescription = "关闭",
                                ) {
                                    SheetCloseIcon()
                                }
                            }
                        }
                        ToneDivider(subtle = true)
                    }

                    CompositionLocalProvider(LocalToneContentColor provides colors.ink) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = spacing.space5, vertical = spacing.space3),
                            content = content,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SheetCloseIcon() {
    val tint = LocalToneContentColor.current
    Canvas(modifier = Modifier.size(16.dp)) {
        val stroke = 1.6.dp.toPx()
        val pad = stroke
        drawLine(
            color = tint,
            start = Offset(pad, pad),
            end = Offset(size.width - pad, size.height - pad),
            strokeWidth = stroke,
            cap = StrokeCap.Round,
        )
        drawLine(
            color = tint,
            start = Offset(size.width - pad, pad),
            end = Offset(pad, size.height - pad),
            strokeWidth = stroke,
            cap = StrokeCap.Round,
        )
    }
}
