import SwiftUI

/// Solid-first Tone UI text input (`>= 16pt` input font, `>= 44pt` touch height,
/// `borderControl` >= 3:1 WCAG 1.4.11 contrast).
public struct ToneTextField: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let label: String?
    private let placeholder: String
    @Binding private var text: String
    private let helperText: String?
    private let errorMessage: String?
    private let isSecure: Bool
    private let isMultiline: Bool
    private let isDisabled: Bool
    private let accessibilityIdentifier: String?

    public init(
        label: String? = nil,
        placeholder: String = "",
        text: Binding<String>,
        helperText: String? = nil,
        errorMessage: String? = nil,
        isSecure: Bool = false,
        isMultiline: Bool = false,
        isDisabled: Bool = false,
        accessibilityIdentifier: String? = nil
    ) {
        self.label = label
        self.placeholder = placeholder
        self._text = text
        self.helperText = helperText
        self.errorMessage = errorMessage
        self.isSecure = isSecure
        self.isMultiline = isMultiline
        self.isDisabled = isDisabled
        self.accessibilityIdentifier = accessibilityIdentifier
    }

    public var body: some View {
        let trimmedError = errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedHelper = helperText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasError = !trimmedError.isEmpty
        let borderColor = theme.colors.controlBorderColor(
            hasError: hasError,
            for: colorScheme,
            contrast: colorSchemeContrast
        )
        let hintSummary: String = {
            if hasError {
                return "输入有误：\(trimmedError)"
            }
            return trimmedHelper
        }()

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            if let label, !label.isEmpty {
                Text(label)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            }

            Group {
                if isSecure {
                    SecureField(placeholder, text: $text)
                } else if isMultiline {
                    TextField(placeholder, text: $text, axis: .vertical)
                        .lineLimit(3...6)
                } else {
                    TextField(placeholder, text: $text)
                }
            }
            .toneInputFont()
            .foregroundStyle(
                isDisabled
                    ? theme.colors.inkDisabled.color(for: colorScheme)
                    : theme.colors.ink.color(for: colorScheme)
            )
            .padding(.horizontal, ToneTokens.Spacing.space3)
            .padding(.vertical, ToneTokens.Spacing.space2)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: isMultiline ? .topLeading : .center)
            .background(
                isDisabled
                    ? theme.colors.bgDisabled.color(for: colorScheme)
                    : theme.colors.bgInput.color(for: colorScheme)
            )
            .toneClipped(.md)
            .toneBorder(borderColor, radius: ToneTokens.Radii.md, lineWidth: 1.0)
            .disabled(isDisabled)
            .accessibilityLabel(label ?? placeholder)
            .accessibilityHint(hintSummary)
            .modifier(OptionalAccessibilityIdentifierModifier(identifier: accessibilityIdentifier))

            if hasError {
                Text(trimmedError)
                    .toneFont(.xs, weight: .medium)
                    .foregroundStyle(theme.colors.dangerInk.color(for: colorScheme))
            } else if !trimmedHelper.isEmpty {
                Text(trimmedHelper)
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
            }
        }
    }
}

/// Borderless `floating` segmented control with zero layout shift across active weight changes
/// and `>= 44pt` hit target per option (`P1-09`).
public struct ToneSegmentedControl<Option: Hashable & Sendable>: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let options: [Option]
    @Binding private var selection: Option
    private let titleProvider: (Option) -> String

    public init(
        options: [Option],
        selection: Binding<Option>,
        title: @escaping (Option) -> String
    ) {
        self.options = options
        self._selection = selection
        self.titleProvider = title
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space1_5) {
                ForEach(options, id: \.self) { option in
                    let isSelected = option == selection
                    let label = titleProvider(option)

                    Button {
                        ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                            selection = option
                        }
                    } label: {
                        ZStack {
                            // Hidden semibold copy locks horizontal width for 0pt layout shift.
                            Text(label)
                                .toneFont(.sm, weight: .semibold)
                                .lineLimit(1)
                                .hidden()

                            Text(label)
                                .toneFont(.sm, weight: isSelected ? .semibold : .medium)
                                .lineLimit(1)
                        }
                        .foregroundStyle(
                            isSelected
                                ? theme.colors.ink.color(for: colorScheme)
                                : theme.colors.inkMuted.color(for: colorScheme)
                        )
                        .padding(.horizontal, ToneTokens.Spacing.space3)
                        .frame(minWidth: ToneTokens.TouchTargets.iosMinPt, minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .background(
                            isSelected
                                ? theme.colors.bgSurface.color(for: colorScheme)
                                : .clear
                        )
                        .toneClipped(.md)
                        .toneBorder(
                            isSelected
                                ? theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
                                : .clear,
                            radius: ToneTokens.Radii.md,
                            lineWidth: isSelected ? 1.0 : 0.0
                        )
                        .contentShape(ToneShapes.rect(.md))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(label)
                    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                }
            }
        }
    }
}
