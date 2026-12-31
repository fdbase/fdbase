package com.fdbase.mobile.core.tone

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.tokens.ToneTokens

internal val LocalInsideToneCard = staticCompositionLocalOf { false }

/**
 * Pure Foundation text primitive wired to [ToneTheme.typography] and [LocalToneContentColor].
 */
@Composable
fun ToneText(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    style: TextStyle = ToneTheme.typography.base,
    textAlign: TextAlign? = null,
    textDecoration: TextDecoration? = null,
    maxLines: Int = Int.MAX_VALUE,
    overflow: TextOverflow = TextOverflow.Ellipsis,
) {
    val resolvedColor = if (color != Color.Unspecified) color else LocalToneContentColor.current
    val resolvedStyle = style.merge(
        TextStyle(
            color = resolvedColor,
            textAlign = textAlign ?: TextAlign.Unspecified,
            textDecoration = textDecoration,
        ),
    )
    BasicText(
        text = text,
        modifier = modifier,
        style = resolvedStyle,
        maxLines = maxLines,
        overflow = overflow,
    )
}

/**
 * Solid-first surface container with optional 1dp border, restrained elevation shadow,
 * and optional dark-mode top highlight line.
 */
@Composable
fun ToneSurface(
    modifier: Modifier = Modifier,
    color: Color = ToneTheme.colors.bgSurface,
    contentColor: Color = ToneTheme.colors.ink,
    shape: Shape = ToneTheme.shapes.none,
    border: BorderStroke? = null,
    topHighlightInDark: Boolean = false,
    shadowElevation: Dp = 0.dp,
    shadowColor: Color = Color.Unspecified,
    content: @Composable BoxScope.() -> Unit,
) {
    val isDark = ToneTheme.isDark
    val colors = ToneTheme.colors
    val highlightColor = colors.borderSubtle
    val resolvedShadowColor = if (shadowColor != Color.Unspecified) {
        shadowColor
    } else {
        val alpha = if (isDark) {
            ToneTokens.Elevation.card.darkShadowAlpha
        } else {
            ToneTokens.Elevation.card.lightShadowAlpha
        }
        colors.ink.copy(alpha = alpha)
    }

    val surfaceModifier = modifier
        .then(
            if (shadowElevation > 0.dp) {
                Modifier.shadow(
                    elevation = shadowElevation,
                    shape = shape,
                    clip = false,
                    ambientColor = resolvedShadowColor,
                    spotColor = resolvedShadowColor,
                )
            } else {
                Modifier
            },
        )
        .clip(shape)
        .background(color = color, shape = shape)
        .then(if (border != null) Modifier.border(border = border, shape = shape) else Modifier)
        .then(
            if (topHighlightInDark && isDark) {
                Modifier.drawWithContent {
                    drawContent()
                    drawLine(
                        color = highlightColor,
                        start = Offset(0f, 0.5f),
                        end = Offset(size.width, 0.5f),
                        strokeWidth = 1f,
                    )
                }
            } else {
                Modifier
            },
        )

    CompositionLocalProvider(LocalToneContentColor provides contentColor) {
        Box(modifier = surfaceModifier, content = content)
    }
}

/**
 * Solid-first Tone card (`bgCard` + `1.dp` `border` + subtle dark top highlight `borderSubtle`).
 *
 * In Light mode, `elevated = true` applies restrained elevation ([ToneTokens.Elevation.sm]) and
 * crisp `borderStrong` stroke so elevated cards are clearly distinguished from flat cards.
 *
 * Enforces P0-04 (never nested cards): if accidentally composed inside an existing [ToneCard],
 * it automatically flattens to an unbordered subtle section so double-card chrome never renders.
 */
@Composable
fun ToneCard(
    modifier: Modifier = Modifier,
    elevated: Boolean = false,
    shape: Shape = ToneTheme.shapes.lg,
    contentPadding: PaddingValues = PaddingValues(ToneTheme.spacing.cardPadding),
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = ToneTheme.colors
    val isDark = ToneTheme.isDark
    val alreadyInsideCard = LocalInsideToneCard.current

    if (alreadyInsideCard) {
        CompositionLocalProvider(LocalToneContentColor provides colors.ink) {
            Column(
                modifier = modifier
                    .clip(ToneTheme.shapes.md)
                    .background(colors.bgSubtle, ToneTheme.shapes.md)
                    .padding(contentPadding),
                content = content,
            )
        }
        return
    }

    val containerColor = if (elevated) colors.bgElevated else colors.bgCard
    val borderColor = if (!isDark && elevated) colors.borderStrong else colors.border
    val lightElevation = if (!isDark && elevated) ToneTokens.Elevation.sm.androidElevation else 0.dp
    val lightShadowColor = if (!isDark && elevated) {
        colors.ink.copy(alpha = ToneTokens.Elevation.sm.lightShadowAlpha)
    } else {
        Color.Unspecified
    }

    ToneSurface(
        modifier = modifier,
        color = containerColor,
        contentColor = colors.ink,
        shape = shape,
        border = BorderStroke(1.dp, borderColor),
        topHighlightInDark = true,
        shadowElevation = lightElevation,
        shadowColor = lightShadowColor,
    ) {
        CompositionLocalProvider(LocalInsideToneCard provides true) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(contentPadding),
                content = content,
            )
        }
    }
}

/**
 * 1dp architectural hairline divider.
 */
@Composable
fun ToneDivider(
    modifier: Modifier = Modifier,
    subtle: Boolean = false,
    thickness: Dp = 1.dp,
) {
    val dividerColor = if (subtle) ToneTheme.colors.borderSubtle else ToneTheme.colors.border
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(thickness)
            .background(dividerColor),
    )
}
