// GENERATED FILE — DO NOT HAND-EDIT.
// Source: contracts/tone-tokens.json (Tone UI v1.3.0 / TN-BRAND-111)
// Regenerate with: python3 scripts/generate-tone-tokens.py

package com.fdbase.mobile.core.tone.tokens

import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.spring
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Immutable
data class ToneColorPalette(
    val accent: Color,
    val accentBorder: Color,
    val accentHover: Color,
    val accentInk: Color,
    val accentSoft: Color,
    val accentSolid: Color,
    val ai: Color,
    val aiBorder: Color,
    val aiInk: Color,
    val aiSoft: Color,
    val aiSolid: Color,
    val bg: Color,
    val bgActive: Color,
    val bgBubble: Color,
    val bgCard: Color,
    val bgDisabled: Color,
    val bgElevated: Color,
    val bgHover: Color,
    val bgInput: Color,
    val bgMuted: Color,
    val bgPopover: Color,
    val bgRecessed: Color,
    val bgSelected: Color,
    val bgSidebar: Color,
    val bgStage: Color,
    val bgSubtle: Color,
    val bgSurface: Color,
    val border: Color,
    val borderControl: Color,
    val borderHover: Color,
    val borderStrong: Color,
    val borderSubtle: Color,
    val canvasBase: Color,
    val chart1: Color,
    val chart2: Color,
    val chart3: Color,
    val chart4: Color,
    val chart5: Color,
    val chart6: Color,
    val chart7: Color,
    val chart8: Color,
    val chartDivMid: Color,
    val chartDivNeg: Color,
    val chartDivPos: Color,
    val chartSeq1: Color,
    val chartSeq2: Color,
    val chartSeq3: Color,
    val chartSeq4: Color,
    val chartSeq5: Color,
    val controlThumb: Color,
    val controlTrack: Color,
    val danger: Color,
    val dangerBorder: Color,
    val dangerInk: Color,
    val dangerSoft: Color,
    val dangerSolid: Color,
    val glassMediaBg: Color,
    val glassMediaBorder: Color,
    val info: Color,
    val infoBorder: Color,
    val infoInk: Color,
    val infoSoft: Color,
    val infoSolid: Color,
    val ink: Color,
    val inkDisabled: Color,
    val inkFaint: Color,
    val inkMuted: Color,
    val inkOnAccent: Color,
    val inkOnAi: Color,
    val inkOnDanger: Color,
    val inkOnInfo: Color,
    val inkOnPrimary: Color,
    val inkOnSecondary: Color,
    val inkOnSuccess: Color,
    val inkOnWarning: Color,
    val inkSecondary: Color,
    val primary: Color,
    val primaryActive: Color,
    val primaryHover: Color,
    val scrim: Color,
    val secondary: Color,
    val secondaryHover: Color,
    val selectionBg: Color,
    val selectionInk: Color,
    val success: Color,
    val successBorder: Color,
    val successInk: Color,
    val successSoft: Color,
    val successSolid: Color,
    val switchTrack: Color,
    val warning: Color,
    val warningBorder: Color,
    val warningInk: Color,
    val warningSoft: Color,
    val warningSolid: Color
)

@Immutable
data class ToneTypeScaleSpec(
    val fontSize: TextUnit,
    val lineHeight: TextUnit,
    val fontWeight: Int,
    val letterSpacingEm: Float,
)

@Immutable
data class ToneSpringPreset(
    val dampingRatio: Float,
    val stiffness: Float,
    val settleMs: Int,
) {
    fun <T> toComposeSpring(): SpringSpec<T> = spring(
        dampingRatio = dampingRatio,
        stiffness = stiffness,
    )
}

@Immutable
data class ToneElevationLevel(
    val lightShadowAlpha: Float,
    val darkShadowAlpha: Float,
    val blur: Dp,
    val offsetY: Dp,
    val androidElevation: Dp,
)

object ToneTokens {
    const val SPEC_VERSION: String = "1.3.0"
    const val BRAND_CODE: String = "TN-BRAND-111"
    const val SUPERELLIPSE_EXPONENT: Float = 1.75f
    const val CORNER_SMOOTHING: Float = 0.65f

    val LightColors: ToneColorPalette = ToneColorPalette(
        accent = Color(0xFF09090BL),
        accentBorder = Color(0xFFD4D4D8L),
        accentHover = Color(0xFF27272AL),
        accentInk = Color(0xFF09090BL),
        accentSoft = Color(0xFFF4F4F5L),
        accentSolid = Color(0xFF09090BL),
        ai = Color(0xFF5B5BD6L),
        aiBorder = Color(0xFFDCDEF9L),
        aiInk = Color(0xFF524EC2L),
        aiSoft = Color(0xFFF4F4FDL),
        aiSolid = Color(0xFF5B5BD6L),
        bg = Color(0xFFFFFFFFL),
        bgActive = Color(0x1409090BL),
        bgBubble = Color(0xFFF4F4F5L),
        bgCard = Color(0xFFFFFFFFL),
        bgDisabled = Color(0x0A09090BL),
        bgElevated = Color(0xFFFFFFFFL),
        bgHover = Color(0x0A09090BL),
        bgInput = Color(0xFFFFFFFFL),
        bgMuted = Color(0x0B09090BL),
        bgPopover = Color(0xFFFFFFFFL),
        bgRecessed = Color(0xFFF4F4F5L),
        bgSelected = Color(0x0F09090BL),
        bgSidebar = Color(0xFFFAFAFAL),
        bgStage = Color(0xFFF4F4F5L),
        bgSubtle = Color(0xFFFAFAFAL),
        bgSurface = Color(0xFFFFFFFFL),
        border = Color(0xFFE8E8EBL),
        borderControl = Color(0xFF8C8C91L),
        borderHover = Color(0xFF717176L),
        borderStrong = Color(0xFFD4D4D8L),
        borderSubtle = Color(0x0E09090BL),
        canvasBase = Color(0xFFFFFFFFL),
        chart1 = Color(0xFF09090BL),
        chart2 = Color(0xFF52525BL),
        chart3 = Color(0xFF8C8C91L),
        chart4 = Color(0xFFE54D2EL),
        chart5 = Color(0xFF29A383L),
        chart6 = Color(0xFFFFC53DL),
        chart7 = Color(0xFF5B5BD6L),
        chart8 = Color(0xFF0090FFL),
        chartDivMid = Color(0xFFE4E4E7L),
        chartDivNeg = Color(0xFFE5484DL),
        chartDivPos = Color(0xFF29A383L),
        chartSeq1 = Color(0xFFFEEBE7L),
        chartSeq2 = Color(0xFFF9C6BCL),
        chartSeq3 = Color(0xFFEC8E7BL),
        chartSeq4 = Color(0xFFE54D2EL),
        chartSeq5 = Color(0xFFD13415L),
        controlThumb = Color(0xFFFFFFFFL),
        controlTrack = Color(0x0E09090BL),
        danger = Color(0xFFCE2D32L),
        dangerBorder = Color(0xFFF4D1D2L),
        dangerInk = Color(0xFFBF2328L),
        dangerSoft = Color(0xFFFDF1F2L),
        dangerSolid = Color(0xFFCE2D32L),
        glassMediaBg = Color(0xA8FFFFFFL),
        glassMediaBorder = Color(0x2409090BL),
        info = Color(0xFF2563A8L),
        infoBorder = Color(0xFFD7E4F2L),
        infoInk = Color(0xFF1D5796L),
        infoSoft = Color(0xFFF2F6FBL),
        infoSolid = Color(0xFF006FCAL),
        ink = Color(0xFF09090BL),
        inkDisabled = Color(0xFFA1A1AAL),
        inkFaint = Color(0xFF64646BL),
        inkMuted = Color(0xFF505056L),
        inkOnAccent = Color(0xFFFFFFFFL),
        inkOnAi = Color(0xFFFFFFFFL),
        inkOnDanger = Color(0xFFFFFFFFL),
        inkOnInfo = Color(0xFFFFFFFFL),
        inkOnPrimary = Color(0xFFFFFFFFL),
        inkOnSecondary = Color(0xFF09090BL),
        inkOnSuccess = Color(0xFFFFFFFFL),
        inkOnWarning = Color(0xFF09090BL),
        inkSecondary = Color(0xFF323236L),
        primary = Color(0xFF09090BL),
        primaryActive = Color(0xFF000000L),
        primaryHover = Color(0xFF27272AL),
        scrim = Color(0x3D09090BL),
        secondary = Color(0xFFF4F4F5L),
        secondaryHover = Color(0xFFE8E8EBL),
        selectionBg = Color(0x1F09090BL),
        selectionInk = Color(0xFF09090BL),
        success = Color(0xFF1A7E64L),
        successBorder = Color(0xFFCDE8DBL),
        successInk = Color(0xFF156F57L),
        successSoft = Color(0xFFEEF8F3L),
        successSolid = Color(0xFF1A7E64L),
        switchTrack = Color(0xFF89898EL),
        warning = Color(0xFFB87700L),
        warningBorder = Color(0xFFEEDFA4L),
        warningInk = Color(0xFF8A4F00L),
        warningSoft = Color(0xFFFCF8E3L),
        warningSolid = Color(0xFFFFC53DL)
    )

    val DarkColors: ToneColorPalette = ToneColorPalette(
        accent = Color(0xFFFAFAFAL),
        accentBorder = Color(0x33FAFAFAL),
        accentHover = Color(0xFFFFFFFFL),
        accentInk = Color(0xFFFAFAFAL),
        accentSoft = Color(0x1AFAFAFAL),
        accentSolid = Color(0xFFFAFAFAL),
        ai = Color(0xFF6262D5L),
        aiBorder = Color(0x575B5BD6L),
        aiInk = Color(0xFFB1A9FFL),
        aiSoft = Color(0x295B5BD6L),
        aiSolid = Color(0xFF5858D2L),
        bg = Color(0xFF0A0A0BL),
        bgActive = Color(0x1CFFFFFFL),
        bgBubble = Color(0xFF1D1D20L),
        bgCard = Color(0xFF171719L),
        bgDisabled = Color(0x0BFFFFFFL),
        bgElevated = Color(0xFF222225L),
        bgHover = Color(0x11FFFFFFL),
        bgInput = Color(0xFF121213L),
        bgMuted = Color(0x13FFFFFFL),
        bgPopover = Color(0xFF1D1D20L),
        bgRecessed = Color(0xFF0F0F10L),
        bgSelected = Color(0x1AFFFFFFL),
        bgSidebar = Color(0xFF121213L),
        bgStage = Color(0xFF222225L),
        bgSubtle = Color(0xFF121213L),
        bgSurface = Color(0xFF171719L),
        border = Color(0xFF262629L),
        borderControl = Color(0xFF6D6D73L),
        borderHover = Color(0xFF86868DL),
        borderStrong = Color(0xFF3F3F44L),
        borderSubtle = Color(0x0FFFFFFFL),
        canvasBase = Color(0xFF0A0A0BL),
        chart1 = Color(0xFFFAFAFAL),
        chart2 = Color(0xFFA1A1AAL),
        chart3 = Color(0xFF71717AL),
        chart4 = Color(0xFFE54D2EL),
        chart5 = Color(0xFF29A383L),
        chart6 = Color(0xFFFFC53DL),
        chart7 = Color(0xFF5B5BD6L),
        chart8 = Color(0xFF0090FFL),
        chartDivMid = Color(0xFF27272AL),
        chartDivNeg = Color(0xFFE5484DL),
        chartDivPos = Color(0xFF29A383L),
        chartSeq1 = Color(0xFF3B1813L),
        chartSeq2 = Color(0xFF6E2920L),
        chartSeq3 = Color(0xFFAC3928L),
        chartSeq4 = Color(0xFFE54D2EL),
        chartSeq5 = Color(0xFFFF977DL),
        controlThumb = Color(0xFF27272AL),
        controlTrack = Color(0x14FFFFFFL),
        danger = Color(0xFFCB3C41L),
        dangerBorder = Color(0x57E5484DL),
        dangerInk = Color(0xFFFF9592L),
        dangerSoft = Color(0x29CF2E33L),
        dangerSolid = Color(0xFFC6292EL),
        glassMediaBg = Color(0xAD121214L),
        glassMediaBorder = Color(0x38FFFFFFL),
        info = Color(0xFF1273C4L),
        infoBorder = Color(0x570090FFL),
        infoInk = Color(0xFF70B8FFL),
        infoSoft = Color(0x290070CCL),
        infoSolid = Color(0xFF0068C0L),
        ink = Color(0xFFFAFAFAL),
        inkDisabled = Color(0xFF52525BL),
        inkFaint = Color(0xFF94949BL),
        inkMuted = Color(0xFFB4B4BAL),
        inkOnAccent = Color(0xFF0A0A0BL),
        inkOnAi = Color(0xFFFFFFFFL),
        inkOnDanger = Color(0xFFFFFFFFL),
        inkOnInfo = Color(0xFFFFFFFFL),
        inkOnPrimary = Color(0xFF0A0A0BL),
        inkOnSecondary = Color(0xFFFAFAFAL),
        inkOnSuccess = Color(0xFFFFFFFFL),
        inkOnWarning = Color(0xFF09090BL),
        inkSecondary = Color(0xFFD4D4D8L),
        primary = Color(0xFFFAFAFAL),
        primaryActive = Color(0xFFFFFFFFL),
        primaryHover = Color(0xFFE4E4E7L),
        scrim = Color(0x94000000L),
        secondary = Color(0xFF222225L),
        secondaryHover = Color(0xFF2D2D32L),
        selectionBg = Color(0x33FAFAFAL),
        selectionInk = Color(0xFFFAFAFAL),
        success = Color(0xFF237F66L),
        successBorder = Color(0x5729A383L),
        successInk = Color(0xFF1FD8A4L),
        successSoft = Color(0x291B7F65L),
        successSolid = Color(0xFF17785EL),
        switchTrack = Color(0xFF707076L),
        warning = Color(0xFFFFC53DL),
        warningBorder = Color(0x52FFC53DL),
        warningInk = Color(0xFFFFCA16L),
        warningSoft = Color(0x26FFC53DL),
        warningSolid = Color(0xFFFFC53DL)
    )

    object Spacing {
        val space0_5: Dp = 2.dp
        val space1: Dp = 4.dp
        val space1_5: Dp = 6.dp
        val space2: Dp = 8.dp
        val space3: Dp = 12.dp
        val space4: Dp = 16.dp
        val space5: Dp = 20.dp
        val space6: Dp = 24.dp
        val space8: Dp = 32.dp
        val space10: Dp = 40.dp
        val space12: Dp = 48.dp
        val space16: Dp = 64.dp
        val cardPadding: Dp = 20.dp
        val fieldGap: Dp = 12.dp
        val gridGutter: Dp = 20.dp
        val inlineGap: Dp = 6.dp
        val rowPaddingY: Dp = 10.dp
        val sectionGap: Dp = 24.dp
        val stackGap: Dp = 12.dp
    }

    object Radii {
        val lg: Dp = 16.dp
        val md: Dp = 10.dp
        val none: Dp = 0.dp
        val pill: Dp = 9999.dp
        val sm: Dp = 6.dp
        val xl: Dp = 22.dp
    }

    object TouchTargets {
        val androidMinDp: Dp = 48.dp
        val controlHeightLg: Dp = 42.dp
        val controlHeightMd: Dp = 36.dp
        val controlHeightSm: Dp = 32.dp
        val iconLg: Dp = 20.dp
        val iconMd: Dp = 16.dp
        val iconSm: Dp = 14.dp
        val iconXl: Dp = 24.dp
        val iconXs: Dp = 12.dp
        val iconStrokePtDp: Dp = 1.5.dp
        val iosMinPt: Dp = 44.dp
        val mobileHeaderHeight: Dp = 52.dp
        val mobileTabBarHeight: Dp = 56.dp
        val sheetHandleHeight: Dp = 4.dp
        val sheetHandleWidth: Dp = 36.dp
    }

    object Typography {
        val size2xl: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 25.sp, lineHeight = 30.5.sp, fontWeight = 600, letterSpacingEm = -0.018f)
        val size3xl: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 31.sp, lineHeight = 35.6.sp, fontWeight = 600, letterSpacingEm = -0.024f)
        val base: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 15.sp, lineHeight = 22.5.sp, fontWeight = 400, letterSpacingEm = -0.004f)
        val caption: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 14.sp, lineHeight = 20.3.sp, fontWeight = 400, letterSpacingEm = 0.0f)
        val lg: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 17.sp, lineHeight = 25.5.sp, fontWeight = 500, letterSpacingEm = -0.004f)
        val sm: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 13.sp, lineHeight = 16.9.sp, fontWeight = 500, letterSpacingEm = 0.0f)
        val xl: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 19.sp, lineHeight = 24.7.sp, fontWeight = 600, letterSpacingEm = -0.015f)
        val xlPlus: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 21.sp, lineHeight = 26.9.sp, fontWeight = 600, letterSpacingEm = -0.015f)
        val xs: ToneTypeScaleSpec = ToneTypeScaleSpec(fontSize = 12.sp, lineHeight = 15.6.sp, fontWeight = 500, letterSpacingEm = 0.0f)
    }

    object Elevation {
        val card: ToneElevationLevel = ToneElevationLevel(lightShadowAlpha = 0.035f, darkShadowAlpha = 0.32f, blur = 3.dp, offsetY = 1.dp, androidElevation = 1.dp)
        val modal: ToneElevationLevel = ToneElevationLevel(lightShadowAlpha = 0.13f, darkShadowAlpha = 0.64f, blur = 44.dp, offsetY = 20.dp, androidElevation = 12.dp)
        val popover: ToneElevationLevel = ToneElevationLevel(lightShadowAlpha = 0.11f, darkShadowAlpha = 0.56f, blur = 28.dp, offsetY = 12.dp, androidElevation = 6.dp)
        val sm: ToneElevationLevel = ToneElevationLevel(lightShadowAlpha = 0.06f, darkShadowAlpha = 0.42f, blur = 10.dp, offsetY = 4.dp, androidElevation = 2.dp)
    }

    object Motion {
        val fluid: ToneSpringPreset = ToneSpringPreset(dampingRatio = 0.9f, stiffness = 494.1f, settleMs = 260)
        val gentle: ToneSpringPreset = ToneSpringPreset(dampingRatio = 0.95f, stiffness = 320.0f, settleMs = 362)
        val pressRelease: ToneSpringPreset = ToneSpringPreset(dampingRatio = 0.802f, stiffness = 1028.6f, settleMs = 225)
        val snappy: ToneSpringPreset = ToneSpringPreset(dampingRatio = 0.878f, stiffness = 577.8f, settleMs = 231)
        val tactile: ToneSpringPreset = ToneSpringPreset(dampingRatio = 0.75f, stiffness = 625.0f, settleMs = 288)

        object Durations {
            const val control: Int = 160
            const val instant: Int = 75
            const val micro: Int = 110
            const val pageEnter: Int = 180
            const val pageExit: Int = 120
            const val panel: Int = 220
            const val pressIn: Int = 90
            const val pressOut: Int = 230
            const val sheet: Int = 300
            const val surface: Int = 220
        }

        object PressScale {
            const val button: Float = 0.98f
            const val card: Float = 0.99f
            const val icon: Float = 0.95f
        }
    }
}
