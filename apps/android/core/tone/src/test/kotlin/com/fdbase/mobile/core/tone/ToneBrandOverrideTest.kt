package com.fdbase.mobile.core.tone

import com.fdbase.mobile.core.model.BrandPalette
import com.fdbase.mobile.core.tone.tokens.ToneTokens
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ToneBrandOverrideTest {

    @Test
    fun `CSS color allowlist accepts hex, rgb, rgba, hsl, hsla, and oklch formats`() {
        val validSamples = listOf(
            "#09b",
            "#09bf",
            "#09090B",
            "#09090BFF",
            "rgb(29, 78, 216)",
            "rgba(29, 78, 216, 0.85)",
            "rgb(29 78 216 / 90%)",
            "hsl(220, 76%, 48%)",
            "hsla(220, 76%, 48%, 1)",
            "oklch(0.45 0.14 260)",
            "oklch(45% 0.14 260deg / 100%)",
        )
        for (sample in validSamples) {
            assertTrue(ToneColorParser.isAllowlisted(sample), "Expected allowlisted: $sample")
            assertNotNull(ToneColorParser.parseOrNull(sample), "Expected parseable: $sample")
        }
    }

    @Test
    fun `CSS color allowlist rejects XSS, CSS variables, url, and malformed strings`() {
        val invalidSamples = listOf(
            "",
            "   ",
            "red",
            "var(--tone-primary)",
            "url(https://evil.example/x.png)",
            "expression(alert(1))",
            "javascript:alert(1)",
            "#12",
            "#12345",
            "#1234567",
            "#GGGGGG",
            "rgb(1,2,3);background:red",
            "oklch(0.5 0.2 120 / " + "1".repeat(70) + ")",
        )
        for (sample in invalidSamples) {
            assertFalse(ToneColorParser.isAllowlisted(sample), "Expected rejected: $sample")
            assertNull(ToneColorParser.parseOrNull(sample), "Expected null parse: $sample")
        }
    }

    @Test
    fun `oklch parsing matches known Tone UI sRGB anchor within tolerance`() {
        // Tone UI Light ink: #09090b -> oklch(0.1408 0.0044 285.82)
        val parsed = ToneColorParser.parseOrNull("oklch(0.1408 0.0044 285.82)")
        assertNotNull(parsed)
        val expected = ToneTokens.LightColors.ink
        assertEquals(expected.red, parsed!!.red, 0.02f)
        assertEquals(expected.green, parsed.green, 0.02f)
        assertEquals(expected.blue, parsed.blue, 0.02f)
    }

    @Test
    fun `applySafely applies all 10 BrandPalette slots in light and dark modes with WCAG AA ink`() {
        val palette = BrandPalette(
            canvasLight = "#F8FAFC",
            canvasDark = "#0B1120",
            surfaceLight = "#FFFFFF",
            surfaceDark = "#111827",
            borderLight = "#CBD5E1",
            borderDark = "#334155",
            accentColor = "#1D4ED8",
            accentColorDark = "#FACC15",
            inkMutedLight = "#475569",
            inkMutedDark = "#94A3B8",
        )
        val override = ToneBrandOverride(palette)

        val light = override.applySafely(ToneTokens.LightColors, darkTheme = false)
        assertEquals(ToneColorParser.parseOrNull("#F8FAFC"), light.bg)
        assertEquals(ToneColorParser.parseOrNull("#F8FAFC"), light.canvasBase)
        assertEquals(ToneColorParser.parseOrNull("#FFFFFF"), light.bgSurface)
        assertEquals(ToneColorParser.parseOrNull("#FFFFFF"), light.bgCard)
        assertEquals(ToneColorParser.parseOrNull("#CBD5E1"), light.border)
        assertEquals(ToneColorParser.parseOrNull("#475569"), light.inkMuted)
        assertEquals(ToneColorParser.parseOrNull("#1D4ED8"), light.primary)
        assertEquals(ToneTokens.LightColors.inkOnPrimary, light.inkOnPrimary)
        assertEquals(0.12f, light.accentSoft.alpha, 0.005f)
        assertEquals(light.primary.red, light.accentSoft.red, 0.005f)
        assertEquals(light.primary.green, light.accentSoft.green, 0.005f)
        assertEquals(light.primary.blue, light.accentSoft.blue, 0.005f)
        assertNotEquals(ToneTokens.LightColors.primaryHover, light.primaryHover)
        assertNotEquals(ToneTokens.LightColors.primaryActive, light.primaryActive)
        assertTrue(
            ToneContrast.contrastRatio(light.inkOnPrimary, light.primary) >= ToneContrast.MIN_TEXT_CONTRAST,
        )
        assertTrue(
            ToneContrast.contrastRatio(light.inkOnPrimary, light.primaryHover) >= ToneContrast.MIN_TEXT_CONTRAST,
        )
        assertTrue(
            ToneContrast.contrastRatio(light.inkOnPrimary, light.primaryActive) >= ToneContrast.MIN_TEXT_CONTRAST,
        )

        val dark = override.applySafely(ToneTokens.DarkColors, darkTheme = true)
        assertEquals(ToneColorParser.parseOrNull("#0B1120"), dark.bg)
        assertEquals(ToneColorParser.parseOrNull("#0B1120"), dark.canvasBase)
        assertEquals(ToneColorParser.parseOrNull("#111827"), dark.bgSurface)
        assertEquals(ToneColorParser.parseOrNull("#111827"), dark.bgCard)
        assertEquals(ToneColorParser.parseOrNull("#334155"), dark.border)
        assertEquals(ToneColorParser.parseOrNull("#94A3B8"), dark.inkMuted)
        assertEquals(ToneColorParser.parseOrNull("#FACC15"), dark.primary)
        // Bright yellow accent in dark mode MUST pick dark ink for >= 4.5:1 contrast
        assertEquals(ToneTokens.LightColors.ink, dark.inkOnPrimary)
        assertEquals(0.16f, dark.accentSoft.alpha, 0.005f)
        assertEquals(dark.primary.red, dark.accentSoft.red, 0.005f)
        assertNotEquals(ToneTokens.DarkColors.primaryHover, dark.primaryHover)
        assertNotEquals(ToneTokens.DarkColors.primaryActive, dark.primaryActive)
        assertTrue(
            ToneContrast.contrastRatio(dark.inkOnPrimary, dark.primary) >= ToneContrast.MIN_TEXT_CONTRAST,
        )
        assertTrue(
            ToneContrast.contrastRatio(dark.inkOnPrimary, dark.primaryHover) >= ToneContrast.MIN_TEXT_CONTRAST,
        )
        assertTrue(
            ToneContrast.contrastRatio(dark.inkOnPrimary, dark.primaryActive) >= ToneContrast.MIN_TEXT_CONTRAST,
        )
    }

    @Test
    fun `applySafely falls back to base Tone tokens when accent or inkMuted fails WCAG contrast`() {
        val lowContrastLight = BrandPalette(
            canvasLight = "#111111", // fails >= 4.5:1 against light ink #09090B
            surfaceLight = "#222222", // fails >= 4.5:1 against light ink #09090B
            borderLight = "var(--bad)", // fails allowlist
            accentColor = "#F1F5F9", // fails >= 3.0:1 against white canvas
            inkMutedLight = "#D4D4D8", // fails >= 4.5:1 against white canvas
        )
        val resolved = ToneBrandOverride(lowContrastLight).applySafely(
            base = ToneTokens.LightColors,
            darkTheme = false,
        )

        assertEquals(ToneTokens.LightColors.bg, resolved.bg)
        assertEquals(ToneTokens.LightColors.bgSurface, resolved.bgSurface)
        assertEquals(ToneTokens.LightColors.border, resolved.border)
        assertEquals(ToneTokens.LightColors.primary, resolved.primary)
        assertEquals(ToneTokens.LightColors.inkOnPrimary, resolved.inkOnPrimary)
        assertEquals(ToneTokens.LightColors.inkMuted, resolved.inkMuted)
    }

    @Test
    fun `applySafely ignores low-contrast dark accent on dark surface`() {
        val darkLowContrast = BrandPalette(
            accentColorDark = "#18181B", // < 3.0:1 against #0A0A0B / #171719
            inkMutedDark = "#27272A", // < 4.5:1 against #0A0A0B
        )
        val resolved = ToneBrandOverride(darkLowContrast).applySafely(
            base = ToneTokens.DarkColors,
            darkTheme = true,
        )
        assertEquals(ToneTokens.DarkColors.primary, resolved.primary)
        assertEquals(ToneTokens.DarkColors.inkOnPrimary, resolved.inkOnPrimary)
        assertEquals(ToneTokens.DarkColors.inkMuted, resolved.inkMuted)
        assertNotEquals(ToneColorParser.parseOrNull("#18181B"), resolved.primary)
    }
}
