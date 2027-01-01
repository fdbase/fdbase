import SwiftUI
import Testing
import ToneUI

@Suite("ToneUI Design System, Brand Override & WCAG AA Contracts")
struct ToneDesignSystemTests {
    @Test("ToneColorParser accepts allowlisted hex, rgb/rgba, hsl/hsla, and oklch formats and rejects unsafe CSS")
    func parsesAllowlistedColorsAndRejectsUnsafeInputs() throws {
        // Hex 3 / 4 / 6 / 8
        let hex3 = try #require(ToneColorParser.parse("#0af"))
        #expect(hex3.srgbRed == 0.0)
        #expect(abs(hex3.srgbGreen - (170.0 / 255.0)) < 0.01)
        #expect(hex3.srgbBlue == 1.0)
        #expect(hex3.alpha == 1.0)

        let hex4 = try #require(ToneColorParser.parse("#0af8"))
        #expect(abs(hex4.alpha - (136.0 / 255.0)) < 0.01)

        let hex6 = try #require(ToneColorParser.parse("#1A7E64"))
        #expect(abs(hex6.srgbRed - (26.0 / 255.0)) < 0.01)
        #expect(abs(hex6.srgbGreen - (126.0 / 255.0)) < 0.01)
        #expect(abs(hex6.srgbBlue - (100.0 / 255.0)) < 0.01)

        let hex8 = try #require(ToneColorParser.parse("#09090B80"))
        #expect(abs(hex8.alpha - (128.0 / 255.0)) < 0.01)

        // RGB / RGBA (comma and CSS Color 4 slash syntax)
        let rgbComma = try #require(ToneColorParser.parse("rgb(0, 111, 202)"))
        #expect(abs(rgbComma.srgbGreen - (111.0 / 255.0)) < 0.01)
        #expect(abs(rgbComma.srgbBlue - (202.0 / 255.0)) < 0.01)

        let rgbaSlash = try #require(ToneColorParser.parse("rgb(100% 50% 0% / 50%)"))
        #expect(abs(rgbaSlash.srgbRed - 1.0) < 0.01)
        #expect(abs(rgbaSlash.srgbGreen - 0.5) < 0.01)
        #expect(abs(rgbaSlash.alpha - 0.5) < 0.01)

        // HSL / HSLA
        let hsl = try #require(ToneColorParser.parse("hsl(210deg 100% 40%)"))
        #expect(hsl.srgbBlue > hsl.srgbGreen)
        #expect(hsl.srgbGreen > hsl.srgbRed)

        let hsla = try #require(ToneColorParser.parse("hsla(120, 100%, 50%, 0.75)"))
        #expect(abs(hsla.srgbGreen - 1.0) < 0.01)
        #expect(abs(hsla.alpha - 0.75) < 0.01)

        // OKLCH (Tone UI v1.3 native color space)
        let oklchDark = try #require(ToneColorParser.parse("oklch(0.1452 0.0021 286.13)"))
        #expect(oklchDark.srgbRed < 0.08)
        #expect(oklchDark.srgbGreen < 0.08)
        #expect(oklchDark.srgbBlue < 0.08)

        let oklchAccent = try #require(ToneColorParser.parse("oklch(55% 0.16 250 / 100%)"))
        #expect(oklchAccent.srgbBlue > oklchAccent.srgbRed)
        #expect(oklchAccent.alpha == 1.0)
        #expect(oklchAccent.p3Blue != nil)

        // Wide-gamut OKLCH emerald that clips sRGB red to 0.0 retains non-zero Display P3 red channel
        let wideGamutEmerald = try #require(ToneColorParser.parse("oklch(0.68 0.23 150)"))
        #expect(wideGamutEmerald.srgbRed == 0.0)
        let p3Red = try #require(wideGamutEmerald.p3Red)
        #expect(p3Red > 0.05)

        // Reject unsafe / CSS injection / non-allowlisted strings
        let rejected = [
            "",
            "blue",
            "var(--evil)",
            "url(javascript:alert(1))",
            "expression(alert(1))",
            "#12345",
            "#1234567",
            "rgb(1,2,3); background: red",
            "oklch(1.5 0.2 200)",
            "oklch(0.5 -0.1 200)",
        ]
        for bad in rejected {
            #expect(ToneColorParser.parse(bad) == nil, "Expected \(bad) to be rejected")
        }
    }

    @Test("ToneBrandOverride applies valid 10-slot palette, computes WCAG AA inkOnPrimary, and falls back on low contrast")
    func enforcesBrandOverrideAndWCAGFallback() {
        let validOverride = ToneBrandOverride(
            canvasLight: "#F8F9FA",
            canvasDark: "#0B0C0E",
            surfaceLight: "#FFFFFF",
            surfaceDark: "#15171A",
            borderLight: "#D8DCE2",
            borderDark: "#2A2E35",
            accentColor: "#0052CC", // dark blue -> white ink
            accentColorDark: "#FFC53D", // bright amber -> dark ink
            inkMutedLight: "#4A4E57",
            inkMutedDark: "#B8BDC7"
        )

        let palette = validOverride.applySafely(to: .default)
        #expect(palette.bg.light.hex == "#F8F9FA")
        #expect(palette.bg.dark.hex == "#0B0C0E")
        #expect(palette.bgSurface.dark.hex == "#15171A")
        #expect(palette.border.light.hex == "#D8DCE2")
        #expect(palette.accent.light.hex == "#0052CC")
        #expect(palette.primary.light.hex == "#0052CC")
        #expect(palette.inkOnPrimary.light.hex == "#FFFFFF")
        #expect(
            ToneContrast.contrastRatio(foreground: palette.inkOnPrimary.light, background: palette.primary.light)
                >= ToneContrast.minTextContrast
        )

        #expect(palette.accent.dark.hex == "#FFC53D")
        #expect(palette.inkOnPrimary.dark.hex == ToneColorPalette.default.ink.light.hex || palette.inkOnPrimary.dark.hex == ToneColorPalette.default.inkOnPrimary.dark.hex)
        #expect(
            ToneContrast.contrastRatio(foreground: palette.inkOnPrimary.dark, background: palette.primary.dark)
                >= ToneContrast.minTextContrast
        )

        // Low-contrast and invalid overrides must silently fall back to base ToneTokens
        let unsafeOverride = ToneBrandOverride(
            canvasLight: "#101010", // destroys dark ink contrast on light mode
            canvasDark: "#F5F5F5", // destroys light ink contrast on dark mode
            surfaceLight: "javascript:alert(1)",
            borderLight: "#FFFFFF", // identical to bg -> rejected
            accentColor: "#F2F2F2", // < 3:1 against light bg -> rejected
            accentColorDark: "#151517", // < 3:1 against dark bg -> rejected
            inkMutedLight: "#E0E0E0", // < 4.5:1 against light bg -> rejected
            inkMutedDark: "#2A2A2D" // < 4.5:1 against dark bg -> rejected
        )
        let fallbackPalette = unsafeOverride.applySafely(to: .default)
        #expect(fallbackPalette.bg.light == ToneColorPalette.default.bg.light)
        #expect(fallbackPalette.bg.dark == ToneColorPalette.default.bg.dark)
        #expect(fallbackPalette.bgSurface.light == ToneColorPalette.default.bgSurface.light)
        #expect(fallbackPalette.border.light == ToneColorPalette.default.border.light)
        #expect(fallbackPalette.primary.light == ToneColorPalette.default.primary.light)
        #expect(fallbackPalette.primary.dark == ToneColorPalette.default.primary.dark)
        #expect(fallbackPalette.inkMuted.light == ToneColorPalette.default.inkMuted.light)
        #expect(fallbackPalette.inkMuted.dark == ToneColorPalette.default.inkMuted.dark)

        // Mid-gray canvas that breaks base inkMuted (< 4.5:1) when inkMuted is not overridden must fall back
        let midGrayCanvas = ToneBrandOverride(canvasLight: "#9A9AA0", surfaceLight: "#9A9AA0")
        let guardedPalette = midGrayCanvas.applySafely(to: .default)
        #expect(guardedPalette.bg.light == ToneColorPalette.default.bg.light)
        #expect(guardedPalette.bgSurface.light == ToneColorPalette.default.bgSurface.light)
    }

    @Test("Dark mode surfaces follow strict monotonic luminance elevation and Light/Dark text meet WCAG AA")
    func verifiesMonotonicDarkSurfacesAndTextContrast() {
        let c = ToneColorPalette.default
        let darkLayers = [
            c.bgSubtle.dark,
            c.bgCard.dark,
            c.bg.dark,
            c.bgPopover.dark,
            c.bgElevated.dark,
        ]
        for idx in 1..<darkLayers.count {
            let prevL = ToneContrast.relativeLuminance(of: darkLayers[idx - 1])
            let nextL = ToneContrast.relativeLuminance(of: darkLayers[idx])
            #expect(nextL > prevL, "Dark layer \(idx) must have strictly higher luminance than layer \(idx - 1)")
        }

        // Primary & secondary body ink WCAG AA (>= 4.5:1); tertiary muted ink >= 3.0:1
        #expect(ToneContrast.contrastRatio(foreground: c.ink.light, background: c.bg.light) >= 4.5)
        #expect(ToneContrast.contrastRatio(foreground: c.ink.dark, background: c.bg.dark) >= 4.5)
        #expect(ToneContrast.contrastRatio(foreground: c.inkSecondary.light, background: c.bg.light) >= 4.5)
        #expect(ToneContrast.contrastRatio(foreground: c.inkSecondary.dark, background: c.bg.dark) >= 4.5)
        #expect(ToneContrast.contrastRatio(foreground: c.inkMuted.light, background: c.bg.light) >= 3.0)
        #expect(ToneContrast.contrastRatio(foreground: c.inkMuted.dark, background: c.bg.dark) >= 4.5)

        // Control borders meet WCAG 1.4.11 (>= 3.0:1)
        #expect(ToneContrast.contrastRatio(foreground: c.borderControl.light, background: c.bgInput.light) >= 3.0)
        #expect(ToneContrast.contrastRatio(foreground: c.borderControl.dark, background: c.bgInput.dark) >= 3.0)

        // Semantic danger button polarity uses inkOnDanger (#FFFFFF) with >= 4.5:1 contrast
        #expect(c.inkOnDanger.light.hex == "#FFFFFF")
        #expect(c.inkOnDanger.dark.hex == "#FFFFFF")
        #expect(ToneContrast.contrastRatio(foreground: c.inkOnDanger.light, background: c.dangerSolid.light) >= 4.5)
        #expect(ToneContrast.contrastRatio(foreground: c.inkOnDanger.dark, background: c.dangerSolid.dark) >= 4.5)
    }

    @Test("Concentric corner radius math, typography floor (>= 12pt), weights (400/500/600), and Reduce Motion fallback")
    func verifiesGeometryTypographyAndMotionContracts() {
        // Concentric radius math
        #expect(ToneShapes.concentricRadius(outer: ToneTokens.Radii.lg, padding: ToneTokens.Spacing.space2) == 8.0)
        #expect(ToneShapes.concentricRadius(outer: ToneTokens.Radii.sm, padding: ToneTokens.Spacing.space3) == 2.0)
        #expect(ToneShapes.concentricRadius(outer: 22.0, padding: 6.0) == 16.0)

        // Typography hard floor >= 12pt and weights strictly 400 / 500 / 600
        let allowedWeights: Set<Int> = [400, 500, 600]
        for style in ToneTextStyle.allCases {
            let spec = ToneTypography.spec(for: style)
            #expect(spec.size >= 12.0, "Style \(style.rawValue) fell below 12pt floor")
            #expect(allowedWeights.contains(spec.weight), "Style \(style.rawValue) has disallowed weight \(spec.weight)")
        }
        #expect(ToneTypography.minimumInputPointSize >= 16.0)

        // Single-source springs & Reduce Motion fallback
        for kind in ToneSpringKind.allCases {
            #expect(ToneMotion.animation(kind, reduceMotion: true) == nil)
            #expect(ToneMotion.animation(kind, reduceMotion: false) != nil)
        }
        #expect(ToneMotion.preset(for: .snappy).settleMs <= 250)
        #expect(ToneMotion.preset(for: .pressRelease).settleMs <= 250)

        // Proportional line-height spacing scales cleanly with Dynamic Type
        let baseSpacing = ToneTypography.scaledLineSpacing(for: .base)
        #expect(abs(baseSpacing - (22.5 - 15.0)) < 0.01)
        let xxlSpacing = ToneTypography.scaledLineSpacing(for: .base, effectiveSize: 30.0)
        #expect(abs(xxlSpacing - 15.0) < 0.01)

        // High-contrast border step-up (ColorSchemeContrast.increased)
        let palette = ToneColorPalette.default
        #expect(palette.resolvedBorderToken(subtle: true, contrast: .standard) == palette.borderSubtle)
        #expect(palette.resolvedBorderToken(subtle: true, contrast: .increased) == palette.border)
        #expect(palette.resolvedBorderToken(subtle: false, contrast: .standard) == palette.border)
        #expect(palette.resolvedBorderToken(subtle: false, contrast: .increased) == palette.borderStrong)

        // Toast duration adapts to presence of undo/recovery action
        let passiveToast = ToneToastModel(message: "已保存修改", tone: .success)
        let undoToast = ToneToastModel(message: "已归档会话", tone: .neutral, actionTitle: "撤销")
        #expect(undoToast.durationSeconds > passiveToast.durationSeconds)
    }

    @Test("ToneColorPalette and ToneTheme are reference-boxed to prevent SwiftUI Environment stack overflow")
    func verifiesReferenceBoxedThemeMemoryLayoutAndValueSemantics() {
        // P0 stack-overflow regression guard: previously ToneColorPalette was 18,240 B and ToneTheme was 18,401 B
        #expect(MemoryLayout<ToneColorPalette>.size <= 32)
        #expect(MemoryLayout<ToneColorPalette>.size <= 16)
        #expect(MemoryLayout<ToneTheme>.size <= 128)
        #expect(MemoryLayout<ToneTheme>.size <= 64)

        // Default theme identity & value equality
        let defaultA = ToneTheme.default
        let defaultB = ToneTheme()
        #expect(defaultA == defaultB)
        #expect(defaultA.hashValue == defaultB.hashValue)

        // Distinct instances with identical brand overrides compare and hash equally
        let override = ToneBrandOverride(
            canvasLight: "#F8F9FA",
            accentColor: "#0052CC",
            accentColorDark: "#FFC53D"
        )
        let brandedA = ToneTheme(brandOverride: override)
        let brandedB = ToneTheme(brandOverride: override)
        let otherBranded = ToneTheme(brandOverride: ToneBrandOverride(accentColor: "#1A7E64"))
        #expect(brandedA == brandedB)
        #expect(brandedA.hashValue == brandedB.hashValue)
        #expect(brandedA != defaultA)
        #expect(brandedA != otherBranded)
        #expect(brandedA.colors.accent.light.hex == "#0052CC")
        #expect(brandedA.brandOverride == override)

        // Copy-on-write mutation isolation on ToneColorPalette
        var mutated = ToneColorPalette.default
        let customBg = ToneAdaptiveColor(
            light: ToneTokens.Colors.bgSubtle.light,
            dark: ToneTokens.Colors.bgSubtle.dark
        )
        mutated.bg = customBg
        #expect(mutated.bg == customBg)
        #expect(ToneColorPalette.default.bg == ToneTokens.Colors.bg)
        #expect(mutated != ToneColorPalette.default)

        // Restore original value -> logical equality & hash match .default again
        mutated.bg = ToneTokens.Colors.bg
        #expect(mutated == ToneColorPalette.default)
        #expect(mutated.hashValue == ToneColorPalette.default.hashValue)
    }

    @Test("ToneImageZoomGeometry fits images and clamps pan offsets cleanly within zoomed bounds")
    func verifiesFullscreenImageZoomAndPanBounds() {
        let viewport = CGSize(width: 390, height: 844)
        let squareImage = CGSize(width: 1000, height: 1000)

        let fitted = ToneImageZoomGeometry.fittedSize(imageSize: squareImage, in: viewport)
        #expect(abs(fitted.width - 390) < 0.01)
        #expect(abs(fitted.height - 390) < 0.01)

        // At 1x zoom, panning must clamp strictly to .zero
        let at1x = ToneImageZoomGeometry.clampedOffset(
            CGSize(width: 120, height: -80),
            imageSize: squareImage,
            viewportSize: viewport,
            scale: 1.0
        )
        #expect(at1x == .zero)

        // At 2x zoom: scaled size is 780x780 -> X pans up to ±195, Y stays centered (780 < 844)
        let at2x = ToneImageZoomGeometry.clampedOffset(
            CGSize(width: 500, height: 200),
            imageSize: squareImage,
            viewportSize: viewport,
            scale: 2.0
        )
        #expect(abs(at2x.width - 195.0) < 0.01)
        #expect(at2x.height == 0.0)

        // At 3x zoom: scaled size is 1170x1170 -> X pans up to ±390, Y pans up to ±163
        let at3x = ToneImageZoomGeometry.clampedOffset(
            CGSize(width: -999, height: -999),
            imageSize: squareImage,
            viewportSize: viewport,
            scale: 3.0
        )
        #expect(abs(at3x.width - (-390.0)) < 0.01)
        #expect(abs(at3x.height - (-163.0)) < 0.01)

        // Scale clamping enforces [1.0, 4.0]
        #expect(ToneImageZoomGeometry.clampedScale(0.25) == 1.0)
        #expect(ToneImageZoomGeometry.clampedScale(9.5) == 4.0)
        #expect(ToneImageZoomGeometry.clampedScale(.nan) == 1.0)
    }

    @Test("ToneIconButton accepts accessibilityIdentifier and toneInteractivePopEnabled compiles cleanly")
    @MainActor
    func verifiesIconButtonAccessibilityIdentifierAndChromeModifier() {
        let iconButton = ToneIconButton(
            systemImage: "chevron.left",
            accessibilityLabel: "返回",
            isBordered: true,
            accessibilityIdentifier: "nav_back_btn"
        ) {}
        .toneInteractivePopEnabled()
        .toneTheme(.default)
        _ = iconButton
    }
}
