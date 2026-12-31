package com.fdbase.mobile.core.tone

import androidx.compose.runtime.Immutable
import androidx.compose.ui.unit.Dp
import com.fdbase.mobile.core.tone.tokens.ToneTokens

@Immutable
data class ToneSpacing(
    val space0_5: Dp = ToneTokens.Spacing.space0_5,
    val space1: Dp = ToneTokens.Spacing.space1,
    val space1_5: Dp = ToneTokens.Spacing.space1_5,
    val space2: Dp = ToneTokens.Spacing.space2,
    val space3: Dp = ToneTokens.Spacing.space3,
    val space4: Dp = ToneTokens.Spacing.space4,
    val space5: Dp = ToneTokens.Spacing.space5,
    val space6: Dp = ToneTokens.Spacing.space6,
    val space8: Dp = ToneTokens.Spacing.space8,
    val space10: Dp = ToneTokens.Spacing.space10,
    val space12: Dp = ToneTokens.Spacing.space12,
    val space16: Dp = ToneTokens.Spacing.space16,
    val inlineGap: Dp = ToneTokens.Spacing.inlineGap,
    val fieldGap: Dp = ToneTokens.Spacing.fieldGap,
    val stackGap: Dp = ToneTokens.Spacing.stackGap,
    val cardPadding: Dp = ToneTokens.Spacing.cardPadding,
    val sectionGap: Dp = ToneTokens.Spacing.sectionGap,
    val gridGutter: Dp = ToneTokens.Spacing.gridGutter,
    val rowPaddingY: Dp = ToneTokens.Spacing.rowPaddingY,
    val minTouchTarget: Dp = ToneTokens.TouchTargets.androidMinDp,
    val mobileHeaderHeight: Dp = ToneTokens.TouchTargets.mobileHeaderHeight,
    val mobileTabBarHeight: Dp = ToneTokens.TouchTargets.mobileTabBarHeight,
    val sheetHandleWidth: Dp = ToneTokens.TouchTargets.sheetHandleWidth,
    val sheetHandleHeight: Dp = ToneTokens.TouchTargets.sheetHandleHeight,
) {
    companion object {
        val Default: ToneSpacing = ToneSpacing()
    }
}
