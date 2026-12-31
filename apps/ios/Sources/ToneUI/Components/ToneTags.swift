import SwiftUI

/// Functional semantic tone roles adhering strictly to 90/9/1 color proportion (`P0-05`).
public enum ToneSemanticTone: String, Sendable, Hashable, CaseIterable {
    case neutral
    case success
    case warning
    case danger
    case info
    case ai
}

/// Non-interactive visual pill matching ``ToneChip`` styling for use inside `Menu` labels
/// or non-button containers without nesting a `Button` inside another interactive control.
public struct ToneChipLabel: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let title: String
    private let systemImage: String?
    private let isSelected: Bool

    public init(
        _ title: String,
        systemImage: String? = nil,
        isSelected: Bool = false
    ) {
        self.title = title
        self.systemImage = systemImage
        self.isSelected = isSelected
    }

    public var body: some View {
        HStack(spacing: ToneTokens.Spacing.space1_5) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
            }
            Text(title)
                .toneFont(.sm, weight: isSelected ? .semibold : .medium)
                .lineLimit(1)
        }
        .foregroundStyle(
            isSelected
                ? theme.colors.inkOnPrimary.color(for: colorScheme)
                : theme.colors.inkSecondary.color(for: colorScheme)
        )
        .padding(.horizontal, ToneTokens.Spacing.space3)
        .frame(minWidth: ToneTokens.TouchTargets.iosMinPt, minHeight: ToneTokens.TouchTargets.iosMinPt)
        .background(
            isSelected
                ? theme.colors.primary.color(for: colorScheme)
                : theme.colors.bgSurface.color(for: colorScheme)
        )
        .toneClippedCapsule()
        .toneCapsuleBorder(
            isSelected
                ? .clear
                : theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
            lineWidth: isSelected ? 0.0 : 1.0
        )
        .contentShape(ToneShapes.capsule)
    }
}

/// Interactive filter/selection chip with `>= 44pt` touch target and continuous capsule geometry.
public struct ToneChip: View {
    private let title: String
    private let systemImage: String?
    private let isSelected: Bool
    private let action: () -> Void

    public init(
        _ title: String,
        systemImage: String? = nil,
        isSelected: Bool = false,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.isSelected = isSelected
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            ToneChipLabel(title, systemImage: systemImage, isSelected: isSelected)
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleButton))
        .accessibilityLabel(title)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
    }
}

/// Restrained status badge using solid `bgSubtle` paper + `1pt` semantic border + semantic ink.
public struct ToneBadge: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let text: String
    private let tone: ToneSemanticTone

    public init(_ text: String, tone: ToneSemanticTone = .neutral) {
        self.text = text
        self.tone = tone
    }

    public var body: some View {
        Text(text)
            .toneFont(.xs, weight: .medium, monospacedDigits: true)
            .foregroundStyle(inkColor)
            .padding(.horizontal, ToneTokens.Spacing.space2)
            .padding(.vertical, ToneTokens.Spacing.space1)
            .background(theme.colors.bgSubtle.color(for: colorScheme))
            .toneClippedCapsule()
            .toneCapsuleBorder(borderColor, lineWidth: 1.0)
    }

    private var inkColor: Color {
        switch tone {
        case .neutral:
            return theme.colors.inkSecondary.color(for: colorScheme)
        case .success:
            return theme.colors.successInk.color(for: colorScheme)
        case .warning:
            return theme.colors.warningInk.color(for: colorScheme)
        case .danger:
            return theme.colors.dangerInk.color(for: colorScheme)
        case .info:
            return theme.colors.infoInk.color(for: colorScheme)
        case .ai:
            return theme.colors.aiInk.color(for: colorScheme)
        }
    }

    private var borderColor: Color {
        switch tone {
        case .neutral:
            return theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
        case .success:
            return theme.colors.successBorder.color(for: colorScheme)
        case .warning:
            return theme.colors.warningBorder.color(for: colorScheme)
        case .danger:
            return theme.colors.dangerBorder.color(for: colorScheme)
        case .info:
            return theme.colors.infoBorder.color(for: colorScheme)
        case .ai:
            return theme.colors.aiBorder.color(for: colorScheme)
        }
    }
}
