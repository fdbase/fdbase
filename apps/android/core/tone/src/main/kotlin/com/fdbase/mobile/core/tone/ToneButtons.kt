package com.fdbase.mobile.core.tone

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

enum class ToneButtonVariant {
    Primary,
    Secondary,
    Ghost,
    Danger,
    DangerOutline,
}

/**
 * Solid-first Tone button adhering to 90/9/1 polarity and `>= 48.dp` touch target:
 * - [ToneButtonVariant.Primary]: `primary` + `inkOnPrimary` (single primary CTA per viewport)
 * - [ToneButtonVariant.Secondary]: `secondary` + `1.dp` `borderStrong` + `inkOnSecondary`
 * - [ToneButtonVariant.Ghost]: transparent + `ink`
 * - [ToneButtonVariant.Danger]: `dangerSolid` + `inkOnDanger` (NEVER `inkOnPrimary`)
 * - [ToneButtonVariant.DangerOutline]: `bgSurface` + `1.dp` `danger` (`>= 3.0:1`) + `dangerInk`
 *
 * When [loading] is `true`, button width remains locked to the label layout to avoid shift.
 */
@Composable
fun ToneButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    variant: ToneButtonVariant = ToneButtonVariant.Primary,
    enabled: Boolean = true,
    loading: Boolean = false,
    leadingIcon: (@Composable () -> Unit)? = null,
    trailingIcon: (@Composable () -> Unit)? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val shape = ToneTheme.shapes.md
    val interactionSource = remember { MutableInteractionSource() }
    val interactive = enabled && !loading

    val containerColor = when {
        !enabled -> colors.bgDisabled
        variant == ToneButtonVariant.Primary -> colors.primary
        variant == ToneButtonVariant.Secondary -> colors.secondary
        variant == ToneButtonVariant.Ghost -> Color.Transparent
        variant == ToneButtonVariant.DangerOutline -> colors.bgSurface
        else -> colors.dangerSolid
    }
    val contentColor = when {
        !enabled -> colors.inkDisabled
        variant == ToneButtonVariant.Primary -> colors.inkOnPrimary
        variant == ToneButtonVariant.Secondary -> colors.inkOnSecondary
        variant == ToneButtonVariant.Ghost -> colors.ink
        variant == ToneButtonVariant.DangerOutline -> colors.dangerInk
        else -> colors.inkOnDanger
    }
    val borderStroke = when {
        !enabled && (variant == ToneButtonVariant.Secondary || variant == ToneButtonVariant.DangerOutline) ->
            BorderStroke(1.dp, colors.border)
        variant == ToneButtonVariant.Secondary -> BorderStroke(1.dp, colors.borderStrong)
        variant == ToneButtonVariant.DangerOutline -> BorderStroke(1.dp, colors.danger)
        else -> null
    }

    Box(
        modifier = modifier
            .defaultMinSize(
                minWidth = spacing.minTouchTarget,
                minHeight = spacing.minTouchTarget,
            )
            .tonePressScale(
                interactionSource = interactionSource,
                pressedScale = ToneTheme.motion.pressScaleButton,
                enabled = interactive,
            )
            .clip(shape)
            .background(containerColor, shape)
            .then(if (borderStroke != null) Modifier.border(borderStroke, shape) else Modifier)
            .clickable(
                interactionSource = interactionSource,
                indication = TonePressIndication,
                enabled = interactive,
                role = Role.Button,
                onClick = onClick,
            )
            .padding(horizontal = spacing.space4, vertical = spacing.space2),
        contentAlignment = Alignment.Center,
    ) {
        CompositionLocalProvider(LocalToneContentColor provides contentColor) {
            Row(
                modifier = Modifier.alpha(if (loading) 0f else 1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
            ) {
                if (leadingIcon != null) {
                    leadingIcon()
                    Spacer(modifier = Modifier.width(spacing.inlineGap))
                }
                ToneText(
                    text = label,
                    color = contentColor,
                    style = ToneTheme.typography.sm,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (trailingIcon != null) {
                    Spacer(modifier = Modifier.width(spacing.inlineGap))
                    trailingIcon()
                }
            }
            if (loading) {
                ToneSpinner(
                    size = 16.dp,
                    strokeWidth = 2.dp,
                    color = contentColor,
                    contentDescription = label,
                )
            }
        }
    }
}

/**
 * Pure icon button enforcing P0-06 & P1-11:
 * - Non-empty [contentDescription] is mandatory
 * - Minimum touch target is locked to `>= 48.dp × 48.dp`
 */
@Composable
fun ToneIconButton(
    onClick: () -> Unit,
    contentDescription: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = Color.Unspecified,
    content: @Composable BoxScope.() -> Unit,
) {
    require(contentDescription.isNotBlank()) {
        "ToneIconButton requires a non-empty contentDescription for accessibility (TONE-MOBILE-011)."
    }
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val shape = ToneTheme.shapes.md
    val interactionSource = remember { MutableInteractionSource() }
    val resolvedTint = when {
        !enabled -> colors.inkDisabled
        tint != Color.Unspecified -> tint
        else -> colors.ink
    }

    Box(
        modifier = modifier
            .defaultMinSize(
                minWidth = spacing.minTouchTarget,
                minHeight = spacing.minTouchTarget,
            )
            .tonePressScale(
                interactionSource = interactionSource,
                pressedScale = ToneTheme.motion.pressScaleIcon,
                enabled = enabled,
            )
            .clip(shape)
            .semantics { this.contentDescription = contentDescription }
            .clickable(
                interactionSource = interactionSource,
                indication = TonePressIndication,
                enabled = enabled,
                role = Role.Button,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        CompositionLocalProvider(LocalToneContentColor provides resolvedTint) {
            content()
        }
    }
}
