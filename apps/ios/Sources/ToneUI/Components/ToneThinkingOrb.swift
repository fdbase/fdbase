import Foundation
import SwiftUI

/// Frame sample for the 30fps monochrome ``ToneThinkingOrb`` triad.
public struct ToneThinkingOrbFrame: Sendable, Equatable {
    public let leadingScale: CGFloat
    public let centerScale: CGFloat
    public let trailingScale: CGFloat
    public let leadingOpacity: Double
    public let centerOpacity: Double
    public let trailingOpacity: Double

    public init(leadingScale: CGFloat, centerScale: CGFloat, trailingScale: CGFloat, leadingOpacity: Double, centerOpacity: Double, trailingOpacity: Double) {
        self.leadingScale = leadingScale
        self.centerScale = centerScale
        self.trailingScale = trailingScale
        self.leadingOpacity = leadingOpacity
        self.centerOpacity = centerOpacity
        self.trailingOpacity = trailingOpacity
    }
}

/// Deterministic 30fps frame-budget & pause gating for ``ToneThinkingOrb``.
public enum ToneThinkingOrbMotion: Sendable {
    public static let maxFPS: Double = 30.0
    public static let frameInterval: TimeInterval = 1.0 / 30.0
    public static let cycleDurationSeconds: TimeInterval = 1.2

    public static func shouldPause(isActive: Bool, isVisible: Bool, isSceneActive: Bool, reduceMotion: Bool) -> Bool {
        !isActive || !isVisible || !isSceneActive || reduceMotion
    }

    public static func sample(at elapsedSeconds: TimeInterval, reduceMotion: Bool) -> ToneThinkingOrbFrame {
        guard !reduceMotion, elapsedSeconds.isFinite else {
            return ToneThinkingOrbFrame(leadingScale: 1.0, centerScale: 1.0, trailingScale: 1.0, leadingOpacity: 0.55, centerOpacity: 0.85, trailingOpacity: 0.55)
        }
        let rawPhase = (elapsedSeconds / cycleDurationSeconds).truncatingRemainder(dividingBy: 1.0)
        let phase = rawPhase < 0 ? rawPhase + 1.0 : rawPhase
        let tau = Double.pi * 2.0
        func wave(_ offset: Double) -> Double { 0.5 + 0.5 * sin((phase + offset) * tau) }
        let w0 = wave(0.0), w1 = wave(0.28), w2 = wave(0.56)
        return ToneThinkingOrbFrame(
            leadingScale: CGFloat(0.82 + w0 * 0.24),
            centerScale: CGFloat(0.82 + w1 * 0.24),
            trailingScale: CGFloat(0.82 + w2 * 0.24),
            leadingOpacity: 0.36 + w0 * 0.64,
            centerOpacity: 0.36 + w1 * 0.64,
            trailingOpacity: 0.36 + w2 * 0.64
        )
    }
}

public enum ToneThinkingOrbSize: Sendable, Hashable {
    case sm, md, lg
    public var dotDiameter: CGFloat {
        switch self { case .sm: ToneTokens.Spacing.space1; case .md: ToneTokens.Spacing.space1_5; case .lg: ToneTokens.Spacing.space2 }
    }
    public var dotSpacing: CGFloat {
        switch self { case .sm: ToneTokens.Spacing.space0_5; case .md: ToneTokens.Spacing.space1; case .lg: ToneTokens.Spacing.space1_5 }
    }
    public var containerHeight: CGFloat {
        switch self { case .sm: ToneTokens.TouchTargets.iconSm; case .md: ToneTokens.TouchTargets.iconLg; case .lg: ToneTokens.TouchTargets.iconXl }
    }
}

public enum ToneThinkingOrbTone: String, Sendable, Hashable {
    case neutral, warning, danger
    func resolveColor(in palette: ToneColorPalette, for colorScheme: ColorScheme) -> Color {
        switch self {
        case .neutral: palette.ink.color(for: colorScheme)
        case .warning: palette.warning.color(for: colorScheme)
        case .danger: palette.danger.color(for: colorScheme)
        }
    }
}

/// Restrained 30fps thinking indicator driven by `TimelineView(.animation(minimumInterval: 1/30))`.
public struct ToneThinkingOrb: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var isVisible = false

    private let size: ToneThinkingOrbSize
    private let tone: ToneThinkingOrbTone
    private let isActive: Bool
    private let accessibilityLabelText: String

    public init(size: ToneThinkingOrbSize = .md, tone: ToneThinkingOrbTone = .neutral, isActive: Bool = true, accessibilityLabel: String = "正在思考") {
        self.size = size
        self.tone = tone
        self.isActive = isActive
        self.accessibilityLabelText = accessibilityLabel
    }

    private var isPaused: Bool {
        ToneThinkingOrbMotion.shouldPause(isActive: isActive, isVisible: isVisible, isSceneActive: scenePhase == .active, reduceMotion: reduceMotion)
    }

    public var body: some View {
        TimelineView(.animation(minimumInterval: ToneThinkingOrbMotion.frameInterval, paused: isPaused)) { context in
            let frame = ToneThinkingOrbMotion.sample(at: context.date.timeIntervalSinceReferenceDate, reduceMotion: isPaused)
            let fill = tone.resolveColor(in: theme.colors, for: colorScheme)
            HStack(spacing: size.dotSpacing) {
                orbDot(scale: frame.leadingScale, opacity: frame.leadingOpacity, fill: fill)
                orbDot(scale: frame.centerScale, opacity: frame.centerOpacity, fill: fill)
                orbDot(scale: frame.trailingScale, opacity: frame.trailingOpacity, fill: fill)
            }
            .frame(height: size.containerHeight)
        }
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabelText)
    }

    private func orbDot(scale: CGFloat, opacity: Double, fill: Color) -> some View {
        Circle().fill(fill).frame(width: size.dotDiameter, height: size.dotDiameter).scaleEffect(scale).opacity(opacity)
    }
}

public enum ToneGlassSurfaceMode: String, Sendable, Equatable, Hashable {
    case glass, solidFallback
}

public struct ToneGlassEnvironmentSnapshot: Sendable, Equatable, Hashable {
    public let isLowPowerMode: Bool
    public let physicalMemoryBytes: UInt64
    public let reduceTransparency: Bool
    public let sustainedSlowFrameSeconds: Double
    public let lastFrameDurationMs: Double

    public init(isLowPowerMode: Bool, physicalMemoryBytes: UInt64, reduceTransparency: Bool = false, sustainedSlowFrameSeconds: Double = 0.0, lastFrameDurationMs: Double = 0.0) {
        self.isLowPowerMode = isLowPowerMode
        self.physicalMemoryBytes = physicalMemoryBytes
        self.reduceTransparency = reduceTransparency
        self.sustainedSlowFrameSeconds = sustainedSlowFrameSeconds
        self.lastFrameDurationMs = lastFrameDurationMs
    }

    public static func live(reduceTransparency: Bool = false, sustainedSlowFrameSeconds: Double = 0.0, lastFrameDurationMs: Double = 0.0) -> ToneGlassEnvironmentSnapshot {
        let info = ProcessInfo.processInfo
        return ToneGlassEnvironmentSnapshot(isLowPowerMode: info.isLowPowerModeEnabled, physicalMemoryBytes: info.physicalMemory, reduceTransparency: reduceTransparency, sustainedSlowFrameSeconds: sustainedSlowFrameSeconds, lastFrameDurationMs: lastFrameDurationMs)
    }
}

/// Zero-switch automatic Light Glass degradation policy (`C16`).
public enum ToneGlassDegradationPolicy: Sendable {
    public static let lowMemoryThresholdBytes: UInt64 = 4 * 1024 * 1024 * 1024
    public static let slowFrameThresholdMs: Double = 25.0
    public static let slowFrameSustainedSeconds: Double = 6.0

    public static func resolveMode(for snapshot: ToneGlassEnvironmentSnapshot) -> ToneGlassSurfaceMode {
        if snapshot.isLowPowerMode || snapshot.physicalMemoryBytes < lowMemoryThresholdBytes || snapshot.reduceTransparency {
            return .solidFallback
        }
        if snapshot.lastFrameDurationMs > slowFrameThresholdMs, snapshot.sustainedSlowFrameSeconds >= slowFrameSustainedSeconds {
            return .solidFallback
        }
        return .glass
    }

    public static func solidFallbackSurface(in palette: ToneColorPalette) -> ToneAdaptiveColor {
        palette.bgElevated
    }

    public static func resolvedSurfaceColor(mode: ToneGlassSurfaceMode, in palette: ToneColorPalette, for colorScheme: ColorScheme) -> ToneColorValue {
        switch mode {
        case .solidFallback: solidFallbackSurface(in: palette).value(for: colorScheme)
        case .glass: palette.glassMediaBg.value(for: colorScheme)
        }
    }

    public static func minimumBackdropTextContrast(mode: ToneGlassSurfaceMode, in palette: ToneColorPalette, for colorScheme: ColorScheme) -> Double {
        let ink = palette.ink.value(for: colorScheme)
        let surface = resolvedSurfaceColor(mode: mode, in: palette, for: colorScheme)
        let onWhite = ToneContrast.contrastRatio(foreground: ink, background: composite(surface, over: ToneTokens.NeutralScale.n0))
        let onBlack = ToneContrast.contrastRatio(foreground: ink, background: composite(surface, over: ToneTokens.NeutralScale.n950))
        return min(onWhite, onBlack)
    }

    private static func composite(_ fg: ToneColorValue, over bg: ToneColorValue) -> ToneColorValue {
        let a = min(max(fg.alpha, 0.0), 1.0)
        if a >= 0.999 { return fg }
        let inv = 1.0 - a
        return ToneColorValue(
            hex: fg.hex,
            srgbRed: min(max(fg.srgbRed * a + bg.srgbRed * inv, 0.0), 1.0),
            srgbGreen: min(max(fg.srgbGreen * a + bg.srgbGreen * inv, 0.0), 1.0),
            srgbBlue: min(max(fg.srgbBlue * a + bg.srgbBlue * inv, 0.0), 1.0),
            alpha: 1.0
        )
    }
}

/// Adaptive Light Glass media-overlay modifier degrading automatically to opaque solid paper on Low Power / <4 GiB RAM.
public struct ToneAdaptiveGlassMediaModifier: ViewModifier {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private let cornerRadius: CGFloat
    private let environmentOverride: ToneGlassEnvironmentSnapshot?

    public init(cornerRadius: CGFloat = ToneTokens.Radii.pill, environmentOverride: ToneGlassEnvironmentSnapshot? = nil) {
        self.cornerRadius = cornerRadius
        self.environmentOverride = environmentOverride
    }

    private var effectiveMode: ToneGlassSurfaceMode {
        ToneGlassDegradationPolicy.resolveMode(for: environmentOverride ?? ToneGlassEnvironmentSnapshot.live(reduceTransparency: reduceTransparency))
    }

    public func body(content: Content) -> some View {
        switch effectiveMode {
        case .glass:
            content.toneGlassMedia(cornerRadius: cornerRadius)
        case .solidFallback:
            content
                .background(ToneShapes.rect(cornerRadius).fill(ToneGlassDegradationPolicy.solidFallbackSurface(in: theme.colors).color(for: colorScheme)))
                .toneClipped(cornerRadius)
                .toneBorder(theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast), radius: cornerRadius, lineWidth: 0.5)
        }
    }
}

public extension View {
    func toneAdaptiveGlassMedia(cornerRadius: CGFloat = ToneTokens.Radii.pill, environmentOverride: ToneGlassEnvironmentSnapshot? = nil) -> some View {
        modifier(ToneAdaptiveGlassMediaModifier(cornerRadius: cornerRadius, environmentOverride: environmentOverride))
    }
}
