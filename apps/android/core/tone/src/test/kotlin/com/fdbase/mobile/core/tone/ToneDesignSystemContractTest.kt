package com.fdbase.mobile.core.tone

import androidx.compose.animation.core.SnapSpec
import androidx.compose.animation.core.SpringSpec
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ToneDesignSystemContractTest {

    @Test
    fun `concentricRadius obeys inner = max(outer - padding, 2dp)`() {
        assertEquals(8.dp, concentricRadius(outer = 16.dp, padding = 8.dp))
        assertEquals(6.dp, concentricRadius(outer = 22.dp, padding = 16.dp))
        assertEquals(2.dp, concentricRadius(outer = 10.dp, padding = 10.dp))
        assertEquals(2.dp, concentricRadius(outer = 6.dp, padding = 12.dp))
        assertEquals(2.dp, concentricRadius(outer = 2.dp, padding = 0.dp))
    }

    @Test
    fun `ToneSquircleShape produces valid outlines and superellipse(1-75) continuous geometry`() {
        val density = Density(density = 2f, fontScale = 1f)
        val box = Size(width = 200f, height = 100f)

        val rect = ToneSquircleShape(0.dp).createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(rect is Outline.Rectangle)

        val unsmoothed = ToneSquircleShape(ToneTokens.Radii.lg, smoothing = 0f)
            .createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(unsmoothed is Outline.Rounded)

        // Small radius fast path aligned to ToneTokens.Radii.sm (6.dp)
        val smFastPath = ToneSquircleShape(ToneTokens.Radii.sm)
            .createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(smFastPath is Outline.Rounded, "Radii.sm (6.dp) should take Outline.Rounded fast path")

        val pill = ToneSquircleShape(ToneTokens.Radii.pill).createOutline(box, LayoutDirection.Ltr, density)
        assertTrue(pill is Outline.Rounded)

        // Verify true G² superellipse(1.75) Bezier control point monotonicity, B''(0) == (0,0), and κ(0) == 0
        val squircle = ToneSquircleGeometry.compute(
            width = box.width,
            height = box.height,
            radiusPx = 32f,
            smoothing = ToneTokens.CORNER_SMOOTHING,
        )
        assertEquals(0.186f, squircle.apex, 0.005f)
        assertEquals(0f, squircle.c2y, 1e-6f)
        assertTrue(1f > squircle.c1x && squircle.c1x > squircle.c2x)
        assertTrue(squircle.c2x > squircle.apex && squircle.apex > 0f)
        val (ddx0, ddy0) = squircle.secondDerivativeAtJoin()
        assertEquals(0f, ddx0, 1e-4f, "Second derivative X at straight-edge join t=0 must be 0")
        assertEquals(0f, ddy0, 1e-4f, "Second derivative Y at straight-edge join t=0 must be 0")
        assertEquals(0f, squircle.curvatureAtJoin(), 1e-5f, "Curvature κ(0) at straight-edge join must be 0")
        assertTrue(squircle.curvatureAtApex() > 0f, "Curvature at 45-degree apex must be positive")
        assertTrue(squircle.extentX <= box.width / 2f)
        assertTrue(squircle.extentY <= box.height / 2f)

        // At smoothing = 0f, apex collapses to exact circular 1 - 1/sqrt(2) ~= 0.2929
        val circle = ToneSquircleGeometry.compute(
            width = box.width,
            height = box.height,
            radiusPx = 32f,
            smoothing = 0f,
        )
        assertEquals(0.2929f, circle.apex, 0.002f)
    }

    @Test
    fun `ToneTokens exposes Elevation, Motion Durations, PressScale, exact settleMs, and DangerOutline contrast`() {
        assertEquals(1.dp, ToneTokens.Elevation.card.androidElevation)
        assertEquals(2.dp, ToneTokens.Elevation.sm.androidElevation)
        assertEquals(6.dp, ToneTokens.Elevation.popover.androidElevation)
        assertEquals(12.dp, ToneTokens.Elevation.modal.androidElevation)
        assertEquals(0.035f, ToneTokens.Elevation.card.lightShadowAlpha, 1e-5f)

        assertEquals(300, ToneTokens.Motion.Durations.sheet)
        assertEquals(180, ToneTokens.Motion.Durations.pageEnter)
        assertEquals(120, ToneTokens.Motion.Durations.pageExit)
        assertEquals(0.98f, ToneTokens.Motion.PressScale.button, 1e-5f)
        assertEquals(0.95f, ToneTokens.Motion.PressScale.icon, 1e-5f)
        assertEquals(0.99f, ToneTokens.Motion.PressScale.card, 1e-5f)

        // Exact settleMs (not roundedSettleMs)
        assertEquals(231, ToneTokens.Motion.snappy.settleMs)
        assertEquals(225, ToneTokens.Motion.pressRelease.settleMs)
        assertEquals(260, ToneTokens.Motion.fluid.settleMs)
        assertEquals(288, ToneTokens.Motion.tactile.settleMs)
        assertEquals(362, ToneTokens.Motion.gentle.settleMs)

        // DangerOutline border & text contrast invariants in both Light and Dark
        listOf("Light" to ToneTokens.LightColors, "Dark" to ToneTokens.DarkColors).forEach { (mode, p) ->
            assertTrue(
                ToneContrast.contrastRatio(p.danger, p.bgSurface) >= ToneContrast.MIN_NON_TEXT_CONTRAST,
                "$mode DangerOutline border (danger on bgSurface) must be >= 3.0:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.dangerInk, p.bgSurface) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode DangerOutline text (dangerInk on bgSurface) must be >= 4.5:1",
            )
            // Sequential heatmap colors + bestInkOn must always satisfy >= 4.5:1
            listOf(p.chartSeq1, p.chartSeq2, p.chartSeq3, p.chartSeq4, p.chartSeq5).forEachIndexed { idx, fill ->
                val ink = ToneContrast.bestInkOn(fill)
                val ratio = ToneContrast.contrastRatio(ink, fill)
                assertTrue(
                    ratio >= ToneContrast.MIN_TEXT_CONTRAST,
                    "$mode chartSeq${idx + 1} with bestInkOn must be >= 4.5:1, got $ratio",
                )
            }
        }
    }

    @Test
    fun `ToneTokens dark surfaces follow strictly monotonic elevation luminance`() {
        val dark = ToneTokens.DarkColors
        val levels = listOf(
            "bg" to dark.bg,
            "bgRecessed" to dark.bgRecessed,
            "bgSubtle" to dark.bgSubtle,
            "bgCard" to dark.bgCard,
            "bgPopover" to dark.bgPopover,
            "bgElevated" to dark.bgElevated,
        )
        val luminances = levels.map { (name, color) -> name to ToneContrast.relativeLuminance(color) }
        for (i in 0 until luminances.lastIndex) {
            val (lowerName, lowerLum) = luminances[i]
            val (higherName, higherLum) = luminances[i + 1]
            assertTrue(
                higherLum > lowerLum,
                "Expected $higherName ($higherLum) > $lowerName ($lowerLum) in dark mode elevation ladder",
            )
        }
    }

    @Test
    fun `ToneTokens light and dark palettes satisfy WCAG 2-1 AA contrast invariants`() {
        listOf("Light" to ToneTokens.LightColors, "Dark" to ToneTokens.DarkColors).forEach { (mode, p) ->
            assertTrue(
                ToneContrast.contrastRatio(p.ink, p.bg) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode ink on bg must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkSecondary, p.bgSurface) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkSecondary on bgSurface must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkMuted, p.bgSurface) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkMuted on bgSurface must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.borderControl, p.bgInput) >= ToneContrast.MIN_NON_TEXT_CONTRAST,
                "$mode borderControl on bgInput must be >= 3.0:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkOnPrimary, p.primary) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkOnPrimary on primary must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkOnDanger, p.dangerSolid) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkOnDanger on dangerSolid must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkOnSuccess, p.successSolid) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkOnSuccess on successSolid must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkOnWarning, p.warningSolid) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkOnWarning on warningSolid must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkOnInfo, p.infoSolid) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkOnInfo on infoSolid must be >= 4.5:1",
            )
            assertTrue(
                ToneContrast.contrastRatio(p.inkOnAi, p.aiSolid) >= ToneContrast.MIN_TEXT_CONTRAST,
                "$mode inkOnAi on aiSolid must be >= 4.5:1",
            )
        }
    }

    @Test
    fun `ToneTypography enforces 12sp floor, 16sp input floor, 400-500-600 weights only, and tabularNums`() {
        val typography = ToneTypography.Default
        val allStyles = listOf(
            "xs" to typography.xs,
            "sm" to typography.sm,
            "caption" to typography.caption,
            "base" to typography.base,
            "input" to typography.input,
            "lg" to typography.lg,
            "xl" to typography.xl,
            "xlPlus" to typography.xlPlus,
            "display2xl" to typography.display2xl,
            "display3xl" to typography.display3xl,
            "code" to typography.code,
        )
        val allowedWeights = setOf(400, 500, 600)
        for ((name, style) in allStyles) {
            assertTrue(style.fontSize.value >= 12f, "$name fontSize ${style.fontSize} < 12sp")
            val weight = style.fontWeight?.weight ?: 400
            assertTrue(weight in allowedWeights, "$name fontWeight $weight not in {400, 500, 600}")
        }
        assertTrue(typography.input.fontSize.value >= 16f, "input fontSize must be >= 16sp")
        assertEquals("tnum", typography.base.tabularNums().fontFeatureSettings)
    }

    @Test
    fun `ToneMotion degrades all springs to snap when reducedMotion is enabled`() {
        assertTrue(ToneMotion.Default.snappySpec<Float>() is SpringSpec)
        assertTrue(ToneMotion.Default.pressReleaseSpec<Float>() is SpringSpec)
        assertTrue(ToneMotion.Default.fluidSpec<Float>() is SpringSpec)
        assertTrue(ToneMotion.Default.tactileSpec<Float>() is SpringSpec)
        assertTrue(ToneMotion.Default.gentleSpec<Float>() is SpringSpec)

        assertTrue(ToneMotion.Reduced.snappySpec<Float>() is SnapSpec)
        assertTrue(ToneMotion.Reduced.pressReleaseSpec<Float>() is SnapSpec)
        assertTrue(ToneMotion.Reduced.fluidSpec<Float>() is SnapSpec)
        assertTrue(ToneMotion.Reduced.tactileSpec<Float>() is SnapSpec)
        assertTrue(ToneMotion.Reduced.gentleSpec<Float>() is SnapSpec)
    }
}
