package com.fdbase.mobile.core.tone

import androidx.compose.runtime.Immutable
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import com.fdbase.mobile.core.tone.tokens.ToneTypeScaleSpec

/**
 * Enables tabular lining numerals (`tnum`) for KPI values, currency amounts,
 * table numbers, countdowns, and timestamps.
 */
fun TextStyle.tabularNums(): TextStyle = copy(fontFeatureSettings = "tnum")

/**
 * Pure Tone UI v1.3 typography scale:
 * - Strict floor `>= 12sp`
 * - Strict weight discipline: `400 / 500 / 600` ONLY
 * - Dedicated `input` style at `16sp` for mobile form controls
 */
@Immutable
data class ToneTypography(
    val xs: TextStyle,
    val sm: TextStyle,
    val caption: TextStyle,
    val base: TextStyle,
    val input: TextStyle,
    val lg: TextStyle,
    val xl: TextStyle,
    val xlPlus: TextStyle,
    val display2xl: TextStyle,
    val display3xl: TextStyle,
    val code: TextStyle,
) {
    companion object {
        val Default: ToneTypography = ToneTypography(
            xs = ToneTokens.Typography.xs.toTextStyle(),
            sm = ToneTokens.Typography.sm.toTextStyle(),
            caption = ToneTokens.Typography.caption.toTextStyle(),
            base = ToneTokens.Typography.base.toTextStyle(),
            input = TextStyle(
                fontFamily = FontFamily.SansSerif,
                fontSize = 16.sp,
                lineHeight = 24.sp,
                fontWeight = FontWeight.Normal,
                letterSpacing = (-0.004f).em,
            ),
            lg = ToneTokens.Typography.lg.toTextStyle(),
            xl = ToneTokens.Typography.xl.toTextStyle(),
            xlPlus = ToneTokens.Typography.xlPlus.toTextStyle(),
            display2xl = ToneTokens.Typography.size2xl.toTextStyle(),
            display3xl = ToneTokens.Typography.size3xl.toTextStyle(),
            code = TextStyle(
                fontFamily = FontFamily.Monospace,
                fontSize = ToneTokens.Typography.sm.fontSize,
                lineHeight = 19.5.sp,
                fontWeight = FontWeight.Normal,
                fontFeatureSettings = "tnum",
            ),
        )

        private fun ToneTypeScaleSpec.toTextStyle(): TextStyle = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontSize = fontSize,
            lineHeight = lineHeight,
            fontWeight = when (fontWeight) {
                600 -> FontWeight.SemiBold
                500 -> FontWeight.Medium
                else -> FontWeight.Normal
            },
            letterSpacing = letterSpacingEm.em,
        )
    }
}
