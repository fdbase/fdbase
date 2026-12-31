package com.fdbase.mobile.core.tone

import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import com.fdbase.mobile.core.model.ThemeMode
import com.fdbase.mobile.core.tone.tokens.ToneColorPalette
import com.fdbase.mobile.core.tone.tokens.ToneTokens

val LocalToneColors = staticCompositionLocalOf<ToneColorPalette> {
    ToneTokens.LightColors
}

val LocalToneTypography = staticCompositionLocalOf<ToneTypography> {
    ToneTypography.Default
}

val LocalToneShapes = staticCompositionLocalOf<ToneShapes> {
    ToneShapes.Default
}

val LocalToneSpacing = staticCompositionLocalOf<ToneSpacing> {
    ToneSpacing.Default
}

val LocalToneMotion = staticCompositionLocalOf<ToneMotion> {
    ToneMotion.Default
}

val LocalToneReducedMotion = staticCompositionLocalOf {
    false
}

val LocalToneDarkTheme = staticCompositionLocalOf {
    false
}

val LocalToneContentColor = compositionLocalOf<Color> {
    ToneTokens.LightColors.ink
}

object ToneTheme {
    val colors: ToneColorPalette
        @Composable
        @ReadOnlyComposable
        get() = LocalToneColors.current

    val typography: ToneTypography
        @Composable
        @ReadOnlyComposable
        get() = LocalToneTypography.current

    val shapes: ToneShapes
        @Composable
        @ReadOnlyComposable
        get() = LocalToneShapes.current

    val spacing: ToneSpacing
        @Composable
        @ReadOnlyComposable
        get() = LocalToneSpacing.current

    val motion: ToneMotion
        @Composable
        @ReadOnlyComposable
        get() = LocalToneMotion.current

    val reducedMotion: Boolean
        @Composable
        @ReadOnlyComposable
        get() = LocalToneReducedMotion.current

    val isDark: Boolean
        @Composable
        @ReadOnlyComposable
        get() = LocalToneDarkTheme.current
}

@Composable
fun ToneTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    brandOverride: ToneBrandOverride? = null,
    reducedMotion: Boolean? = null,
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val systemReducedMotion = rememberSystemReducedMotion()
    val effectiveReducedMotion = reducedMotion ?: systemReducedMotion

    val basePalette = if (darkTheme) ToneTokens.DarkColors else ToneTokens.LightColors
    val resolvedPalette = remember(basePalette, brandOverride, darkTheme) {
        brandOverride?.applySafely(basePalette, darkTheme = darkTheme) ?: basePalette
    }
    val resolvedMotion = remember(effectiveReducedMotion) {
        if (effectiveReducedMotion) ToneMotion.Reduced else ToneMotion.Default
    }

    CompositionLocalProvider(
        LocalToneColors provides resolvedPalette,
        LocalToneTypography provides ToneTypography.Default,
        LocalToneShapes provides ToneShapes.Default,
        LocalToneSpacing provides ToneSpacing.Default,
        LocalToneMotion provides resolvedMotion,
        LocalToneReducedMotion provides effectiveReducedMotion,
        LocalToneDarkTheme provides darkTheme,
        LocalToneContentColor provides resolvedPalette.ink,
        LocalIndication provides TonePressIndication,
        content = content,
    )
}
