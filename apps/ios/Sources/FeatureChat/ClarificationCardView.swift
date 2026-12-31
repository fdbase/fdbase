import FDBCore
import SwiftUI
import ToneUI

/// Native SwiftUI Tone UI v1.3 interactive clarification card for ADR-0017 (`clarification.requested`).
///
/// - Supports single-select and multi-select option lists with `>= 44pt` touch targets.
/// - Extracts `(Recommended)` / `（推荐）` suffixes into a restrained `ToneBadge("推荐", tone: .ai)`
///   while preserving the raw `option.value` verbatim upon submission.
/// - Binds optional free-text input directly to `ChatViewModel.clarificationDraftFreeText` so
///   unsent user drafts are restored to the composer if the run aborts unexpectedly.
public struct ClarificationCardView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let question: ClarificationQuestion
    @Binding private var freeText: String
    private let isSubmitting: Bool
    private let onSubmit: (_ selectedValues: [String], _ freeText: String?) -> Void

    @State private var selectedValues: [String] = []

    public init(
        question: ClarificationQuestion,
        freeText: Binding<String>,
        isSubmitting: Bool = false,
        onSubmit: @escaping (_ selectedValues: [String], _ freeText: String?) -> Void
    ) {
        self.question = question
        self._freeText = freeText
        self.isSubmitting = isSubmitting
        self.onSubmit = onSubmit
    }

    public var body: some View {
        let trimmedNote = freeText.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSubmit = (!selectedValues.isEmpty || !trimmedNote.isEmpty) && !isSubmitting

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                ToneBadge(question.allowsMultiple ? "多选确认" : "需要确认", tone: .ai)
                Spacer(minLength: ToneTokens.Spacing.space2)
            }

            Text(question.prompt)
                .toneFont(.sm, weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .fixedSize(horizontal: false, vertical: true)

            if let description = question.description,
               !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(description)
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !question.options.isEmpty {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    ForEach(question.options) { option in
                        optionRow(option)
                    }
                }
            }

            if question.allowsFreeText {
                TextField(
                    question.freeTextPlaceholder ?? "补充说明（可选）…",
                    text: $freeText,
                    axis: .vertical
                )
                .toneInputFont()
                .lineLimit(1...4)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                .padding(.horizontal, ToneTokens.Spacing.space3)
                .padding(.vertical, ToneTokens.Spacing.space2)
                .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .center)
                .background(theme.colors.bgInput.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(
                    theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.md,
                    lineWidth: 1.0
                )
                .disabled(isSubmitting)
                .accessibilityLabel("补充说明")
                .accessibilityIdentifier("clarification_free_text_input")
            }

            HStack {
                Spacer(minLength: ToneTokens.Spacing.space2)
                ToneButton(
                    "提交回复",
                    variant: .primary,
                    isLoading: isSubmitting,
                    isDisabled: !canSubmit,
                    accessibilityIdentifier: "clarification_submit_btn"
                ) {
                    onSubmit(selectedValues, trimmedNote.isEmpty ? nil : trimmedNote)
                }
            }
        }
        .padding(ToneTokens.Spacing.space3)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.aiBorder.color(for: colorScheme),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
        .onChange(of: question.questionID) { _, _ in
            selectedValues = []
        }
    }

    private func optionRow(_ option: ClarificationOption) -> some View {
        let isSelected = selectedValues.contains(option.value)
        let indicatorName: String
        if question.allowsMultiple {
            indicatorName = isSelected ? "checkmark.square.fill" : "square"
        } else {
            indicatorName = isSelected ? "largecircle.fill.circle" : "circle"
        }

        return Button {
            ToneMotion.withToneAnimation(.fluid, reduceMotion: reduceMotion) {
                toggleSelection(for: option.value)
            }
        } label: {
            HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                Image(systemName: indicatorName)
                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                    .foregroundStyle(
                        isSelected
                            ? theme.colors.primary.color(for: colorScheme)
                            : theme.colors.inkMuted.color(for: colorScheme)
                    )
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                    HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                        Text(option.displayLabel)
                            .toneFont(.sm, weight: isSelected ? .semibold : .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .multilineTextAlignment(.leading)

                        if option.isRecommended {
                            ToneBadge("推荐", tone: .ai)
                        }
                    }

                    if let desc = option.description,
                       !desc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(desc)
                            .toneFont(.xs, weight: .regular)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            .multilineTextAlignment(.leading)
                    }
                }

                Spacer(minLength: ToneTokens.Spacing.space2)
            }
            .padding(.horizontal, ToneTokens.Spacing.space3)
            .padding(.vertical, ToneTokens.Spacing.space2)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
            .background(
                isSelected
                    ? theme.colors.bgCard.color(for: colorScheme)
                    : theme.colors.bgSurface.color(for: colorScheme)
            )
            .toneClipped(.md)
            .toneBorder(
                isSelected
                    ? theme.colors.primary.color(for: colorScheme)
                    : theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                radius: ToneTokens.Radii.md,
                lineWidth: isSelected ? 1.5 : 1.0
            )
            .contentShape(ToneShapes.rect(.md))
        }
        .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleButton))
        .disabled(isSubmitting)
        .accessibilityLabel(option.isRecommended ? "\(option.displayLabel)，推荐" : option.displayLabel)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        .accessibilityIdentifier("clarification_option_\(option.id)")
    }

    private func toggleSelection(for rawValue: String) {
        if question.allowsMultiple {
            if let existingIdx = selectedValues.firstIndex(of: rawValue) {
                selectedValues.remove(at: existingIdx)
            } else {
                selectedValues.append(rawValue)
            }
        } else {
            selectedValues = [rawValue]
        }
    }
}
