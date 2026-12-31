import SwiftUI

/// Solid-first surface elevation tiers for `ToneCard` (`P0-04`).
public enum ToneCardElevation: Sendable, Hashable {
    case standard
    case elevated
}

/// Solid-first card surface (`bgCard` or `bgElevated` + `1pt` `border` + subtle dark-mode
/// top highlight, G² continuous corners). Never nest `ToneCard` inside `ToneCard`.
public struct ToneCard<Content: View>: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let elevation: ToneCardElevation
    private let padding: CGFloat
    private let radius: CGFloat
    private let content: Content

    public init(
        elevation: ToneCardElevation = .standard,
        padding: CGFloat = ToneTokens.Spacing.cardPadding,
        radius: CGFloat = ToneTokens.Radii.lg,
        @ViewBuilder content: () -> Content
    ) {
        self.elevation = elevation
        self.padding = padding
        self.radius = radius
        self.content = content()
    }

    public var body: some View {
        let fill = elevation == .elevated
            ? theme.colors.bgElevated.color(for: colorScheme)
            : theme.colors.bgCard.color(for: colorScheme)

        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill)
            .toneClipped(radius)
            .overlay(alignment: .top) {
                if colorScheme == .dark {
                    Rectangle()
                        .fill(theme.colors.borderSubtle.color(for: colorScheme))
                        .frame(height: 0.5)
                        .padding(.horizontal, radius * 0.5)
                }
            }
            .toneBorder(
                theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                radius: radius,
                lineWidth: 1.0
            )
    }
}

/// Subtle architectural hairline divider.
public struct ToneDivider: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let subtle: Bool

    public init(subtle: Bool = false) {
        self.subtle = subtle
    }

    public var body: some View {
        Rectangle()
            .fill(theme.colors.borderColor(subtle: subtle, for: colorScheme, contrast: colorSchemeContrast))
            .frame(height: subtle ? 0.5 : 1.0)
            .accessibilityHidden(true)
    }
}
