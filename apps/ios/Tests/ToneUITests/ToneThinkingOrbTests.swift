import SwiftUI
import Testing
import ToneUI

@Suite("ToneThinkingOrb 30fps Motion & Light Glass Degradation Contracts (C16)")
struct ToneThinkingOrbTests {
    @Test("ToneThinkingOrb caps frame rate at 30fps and pauses offscreen, inactive, backgrounded, or under Reduce Motion")
    func verifies30fpsBudgetAndPauseGating() {
        #expect(ToneThinkingOrbMotion.maxFPS == 30.0)
        #expect(abs(ToneThinkingOrbMotion.frameInterval - (1.0 / 30.0)) < 0.0001)
        #expect(ToneThinkingOrbMotion.shouldPause(isActive: true, isVisible: true, isSceneActive: true, reduceMotion: false) == false)
        #expect(ToneThinkingOrbMotion.shouldPause(isActive: false, isVisible: true, isSceneActive: true, reduceMotion: false) == true)
        #expect(ToneThinkingOrbMotion.shouldPause(isActive: true, isVisible: false, isSceneActive: true, reduceMotion: false) == true)
        #expect(ToneThinkingOrbMotion.shouldPause(isActive: true, isVisible: true, isSceneActive: false, reduceMotion: false) == true)
        #expect(ToneThinkingOrbMotion.shouldPause(isActive: true, isVisible: true, isSceneActive: true, reduceMotion: true) == true)

        let t0 = ToneThinkingOrbMotion.sample(at: 0.0, reduceMotion: false)
        let t1 = ToneThinkingOrbMotion.sample(at: 0.35, reduceMotion: false)
        #expect(t0 != t1)
        #expect(t0.leadingOpacity >= 0.35 && t0.leadingOpacity <= 1.0)
        #expect(t0.leadingScale >= 0.80 && t0.leadingScale <= 1.10)

        let r0 = ToneThinkingOrbMotion.sample(at: 0.0, reduceMotion: true)
        let r1 = ToneThinkingOrbMotion.sample(at: 0.45, reduceMotion: true)
        #expect(r0 == r1 && r0.leadingScale == 1.0 && r0.centerScale == 1.0 && r0.trailingScale == 1.0)
    }

    @Test("ToneGlassDegradationPolicy degrades Light Glass to solid paper on Low Power, <4 GiB RAM, slow frames, or Reduce Transparency")
    func verifiesLightGlassAutomaticDegradation() {
        let healthy = ToneGlassEnvironmentSnapshot(isLowPowerMode: false, physicalMemoryBytes: 8 * 1024 * 1024 * 1024, reduceTransparency: false, sustainedSlowFrameSeconds: 0.0, lastFrameDurationMs: 12.0)
        #expect(ToneGlassDegradationPolicy.resolveMode(for: healthy) == .glass)
        #expect(ToneGlassDegradationPolicy.resolveMode(for: ToneGlassEnvironmentSnapshot(isLowPowerMode: true, physicalMemoryBytes: 8 * 1024 * 1024 * 1024)) == .solidFallback)
        #expect(ToneGlassDegradationPolicy.resolveMode(for: ToneGlassEnvironmentSnapshot(isLowPowerMode: false, physicalMemoryBytes: 3 * 1024 * 1024 * 1024)) == .solidFallback)
        #expect(ToneGlassDegradationPolicy.resolveMode(for: ToneGlassEnvironmentSnapshot(isLowPowerMode: false, physicalMemoryBytes: 6 * 1024 * 1024 * 1024, sustainedSlowFrameSeconds: 6.0, lastFrameDurationMs: 28.0)) == .solidFallback)
        #expect(ToneGlassDegradationPolicy.resolveMode(for: ToneGlassEnvironmentSnapshot(isLowPowerMode: false, physicalMemoryBytes: 6 * 1024 * 1024 * 1024, sustainedSlowFrameSeconds: 2.0, lastFrameDurationMs: 32.0)) == .glass)
        #expect(ToneGlassDegradationPolicy.resolveMode(for: ToneGlassEnvironmentSnapshot(isLowPowerMode: false, physicalMemoryBytes: 8 * 1024 * 1024 * 1024, reduceTransparency: true)) == .solidFallback)
    }

    @Test("Solid fallback and Light Glass surfaces preserve WCAG AA >= 4.5:1 text contrast over both white and black backdrops")
    func verifiesFourQuadrantBackdropContrast() {
        let palette = ToneColorPalette.default
        for scheme in [ColorScheme.light, ColorScheme.dark] {
            let solid = ToneGlassDegradationPolicy.minimumBackdropTextContrast(mode: .solidFallback, in: palette, for: scheme)
            let glass = ToneGlassDegradationPolicy.minimumBackdropTextContrast(mode: .glass, in: palette, for: scheme)
            #expect(solid >= ToneContrast.minTextContrast)
            #expect(glass >= ToneContrast.minTextContrast)
        }
    }

    @Test("ToneThinkingOrb and ToneAdaptiveGlassMediaModifier instantiate cleanly across all sizes and tones")
    @MainActor
    func verifiesViewInstantiation() {
        for size in [ToneThinkingOrbSize.sm, .md, .lg] {
            #expect(size.dotDiameter > 0 && size.containerHeight >= 12)
        }
        let orb = ToneThinkingOrb(size: .md, tone: .neutral, isActive: true)
        _ = orb.toneAdaptiveGlassMedia(cornerRadius: ToneTokens.Radii.lg, environmentOverride: ToneGlassEnvironmentSnapshot(isLowPowerMode: true, physicalMemoryBytes: 4 * 1024 * 1024 * 1024))
        _ = orb.modifier(ToneAdaptiveGlassMediaModifier(cornerRadius: ToneTokens.Radii.pill, environmentOverride: ToneGlassEnvironmentSnapshot(isLowPowerMode: false, physicalMemoryBytes: 8 * 1024 * 1024 * 1024)))
    }
}
