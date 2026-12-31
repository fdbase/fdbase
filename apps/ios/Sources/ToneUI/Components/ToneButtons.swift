import SwiftUI

/// Visual roles for `ToneButton`.
///
/// Polarity rule: `.danger` strictly pairs `dangerSolid` with `inkOnDanger` (`#FFFFFF`),
/// never `inkOnPrimary`.
public enum ToneButtonVariant: Sendable, Hashable {
    case primary
    case secondary
    case ghost
    case danger
    case dangerOutline
}

/// Tactile press scale `ButtonStyle` backed by `ToneTokens.Motion.pressRelease`
/// with mandatory `accessibilityReduceMotion` guard.
public struct TonePressButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let pressedScale: CGFloat

    public init(pressedScale: CGFloat = ToneMotion.pressScaleButton) {
        self.pressedScale = pressedScale
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? pressedScale : 1.0)
            .opacity(configuration.isPressed ? 0.92 : 1.0)
            .animation(ToneMotion.animation(.pressRelease, reduceMotion: reduceMotion), value: configuration.isPressed)
    }
}

/// Solid-first Tone UI button with `>= 44pt` hit target, zero-jitter width-locked loading state,
/// and WCAG AA semantic polarity.
public struct ToneButton: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let title: String
    private let systemImage: String?
    private let variant: ToneButtonVariant
    private let isLoading: Bool
    private let isDisabled: Bool
    private let fullWidth: Bool
    private let accessibilityIdentifier: String?
    private let action: () -> Void

    public init(
        _ title: String,
        systemImage: String? = nil,
        variant: ToneButtonVariant = .primary,
        isLoading: Bool = false,
        isDisabled: Bool = false,
        fullWidth: Bool = false,
        accessibilityIdentifier: String? = nil,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.variant = variant
        self.isLoading = isLoading
        self.isDisabled = isDisabled
        self.fullWidth = fullWidth
        self.accessibilityIdentifier = accessibilityIdentifier
        self.action = action
    }

    public var body: some View {
        let effectivelyDisabled = isDisabled || isLoading

        Button(action: action) {
            ZStack {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    if let systemImage {
                        Image(systemName: systemImage)
                            .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                    }
                    Text(title)
                        .toneFont(.base, weight: .medium)
                        .lineLimit(1)
                }
                .opacity(isLoading ? 0.0 : 1.0)

                if isLoading {
                    ToneSpinner(tint: foregroundColor, size: ToneTokens.TouchTargets.iconMd)
                }
            }
            .foregroundStyle(effectivelyDisabled && !isLoading ? theme.colors.inkDisabled.color(for: colorScheme) : foregroundColor)
            .padding(.horizontal, ToneTokens.Spacing.space4)
            .frame(
                minWidth: ToneTokens.TouchTargets.iosMinPt,
                maxWidth: fullWidth ? .infinity : nil,
                minHeight: ToneTokens.TouchTargets.iosMinPt
            )
            .background(effectivelyDisabled && !isLoading ? disabledBackgroundColor : backgroundColor)
            .toneClipped(.md)
            .toneBorder(borderColor, radius: ToneTokens.Radii.md, lineWidth: borderLineWidth)
            .contentShape(ToneShapes.rect(.md))
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleButton))
        .disabled(effectivelyDisabled)
        .accessibilityLabel(title)
        .modifier(OptionalAccessibilityIdentifierModifier(identifier: accessibilityIdentifier))
    }

    private var backgroundColor: Color {
        switch variant {
        case .primary:
            return theme.colors.primary.color(for: colorScheme)
        case .secondary:
            return theme.colors.secondary.color(for: colorScheme)
        case .ghost:
            return .clear
        case .danger:
            return theme.colors.dangerSolid.color(for: colorScheme)
        case .dangerOutline:
            return theme.colors.bgSurface.color(for: colorScheme)
        }
    }

    private var disabledBackgroundColor: Color {
        switch variant {
        case .ghost:
            return .clear
        default:
            return theme.colors.bgDisabled.color(for: colorScheme)
        }
    }

    private var foregroundColor: Color {
        switch variant {
        case .primary:
            return theme.colors.inkOnPrimary.color(for: colorScheme)
        case .secondary:
            return theme.colors.inkOnSecondary.color(for: colorScheme)
        case .ghost:
            return theme.colors.ink.color(for: colorScheme)
        case .danger:
            return theme.colors.inkOnDanger.color(for: colorScheme)
        case .dangerOutline:
            return theme.colors.dangerInk.color(for: colorScheme)
        }
    }

    private var borderColor: Color {
        switch variant {
        case .primary, .danger, .ghost:
            return .clear
        case .secondary:
            return theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
        case .dangerOutline:
            return theme.colors.dangerBorder.color(for: colorScheme)
        }
    }

    private var borderLineWidth: CGFloat {
        switch variant {
        case .secondary, .dangerOutline:
            return 1.0
        default:
            return 0.0
        }
    }
}

/// Icon-only Tone UI button enforcing `>= 44×44pt` hit target and mandatory non-empty
/// `accessibilityLabel` (`P0-06` / `TONE-MOBILE-011`).
public struct ToneIconButton: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let systemImage: String
    private let accessibilityLabelText: String
    private let isDisabled: Bool
    private let isBordered: Bool
    private let accessibilityIdentifier: String?
    private let action: () -> Void

    public init(
        systemImage: String,
        accessibilityLabel: String,
        isDisabled: Bool = false,
        isBordered: Bool = false,
        accessibilityIdentifier: String? = nil,
        action: @escaping () -> Void
    ) {
        self.systemImage = systemImage
        let trimmed = accessibilityLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        self.accessibilityLabelText = trimmed.isEmpty ? systemImage : trimmed
        self.isDisabled = isDisabled
        self.isBordered = isBordered
        self.accessibilityIdentifier = accessibilityIdentifier
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                .foregroundStyle(
                    isDisabled
                        ? theme.colors.inkDisabled.color(for: colorScheme)
                        : theme.colors.ink.color(for: colorScheme)
                )
                .frame(
                    minWidth: ToneTokens.TouchTargets.iosMinPt,
                    minHeight: ToneTokens.TouchTargets.iosMinPt
                )
                .background(isBordered ? theme.colors.bgSurface.color(for: colorScheme) : .clear)
                .toneClipped(.md)
                .toneBorder(
                    isBordered
                        ? theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
                        : .clear,
                    radius: ToneTokens.Radii.md,
                    lineWidth: isBordered ? 1.0 : 0.0
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleIcon))
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityLabelText)
        .modifier(OptionalAccessibilityIdentifierModifier(identifier: accessibilityIdentifier))
    }
}

struct OptionalAccessibilityIdentifierModifier: ViewModifier {
    let identifier: String?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let identifier, !identifier.isEmpty {
            content.accessibilityIdentifier(identifier)
        } else {
            content
        }
    }
}

#if DEBUG
private struct ToneControlsPreviewShowcase: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
            ToneCard {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneBadge("运行正常", tone: .success)
                        ToneBadge("待处理 3", tone: .warning)
                        ToneBadge("智能摘要", tone: .ai)
                    }
                    ToneButton("新建工作区对话", systemImage: "square.and.pencil", variant: .primary, fullWidth: true) {}
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        ToneButton("查看详情", variant: .secondary, fullWidth: true) {}
                        ToneButton("移除会话", variant: .dangerOutline, fullWidth: true) {}
                    }
                }
            }
        }
        .padding(ToneTokens.Spacing.space4)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneTheme(ToneTheme())
    }
}

#Preview("Tone Controls · Light") {
    ToneControlsPreviewShowcase()
        .preferredColorScheme(.light)
}

#Preview("Tone Controls · Dark") {
    ToneControlsPreviewShowcase()
        .preferredColorScheme(.dark)
}
#endif
