import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Native SwiftUI Form View renderer respecting `view.formConfig` and submitting records directly.
struct TablesFormView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let viewSpec: TableViewSpec

    @State private var fieldValues: [String: String] = [:]
    @State private var dateRangeEnds: [String: String] = [:]
    @State private var isSubmitting: Bool = false
    @State private var submitError: HumanError?
    @State private var missingFieldNames: [String] = []
    @State private var submittedSuccess: Bool = false

    private var config: TableFormConfig {
        TableFormConfig.parse(from: viewSpec.formConfig)
    }

    private var formFields: [TableField] {
        let writable = viewModel.editableFields
        guard !config.visibleFieldKeys.isEmpty else { return writable }
        let byKey = Dictionary(uniqueKeysWithValues: writable.map { ($0.fieldKey, $0) })
        let ordered = config.visibleFieldKeys.compactMap { byKey[$0] }
        return ordered.isEmpty ? writable : ordered
    }

    var body: some View {
        ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                    Text(config.title ?? viewSpec.name)
                        .toneFont(.lg, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    if let desc = config.description {
                        Text(desc)
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                    }
                }

                if submittedSuccess {
                    VStack(spacing: ToneTokens.Spacing.space3) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 36, weight: .medium))
                            .foregroundStyle(theme.colors.successInk.color(for: colorScheme))
                            .accessibilityHidden(true)
                        Text(config.successMessage)
                            .toneFont(.base, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .multilineTextAlignment(.center)
                        ToneButton("继续填写", variant: .secondary) {
                            fieldValues = [:]
                            dateRangeEnds = [:]
                            missingFieldNames = []
                            submitError = nil
                            submittedSuccess = false
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, ToneTokens.Spacing.space5)
                } else {
                    if let submitError {
                        ToneHumanErrorView(error: submitError)
                    }

                    if !missingFieldNames.isEmpty {
                        ToneInlineBanner(
                            title: "请补全必填字段",
                            message: missingFieldNames.joined(separator: "、"),
                            tone: .warning
                        )
                    }

                    ForEach(formFields) { field in
                        let isRequired = field.required || config.requiredFieldKeys.contains(field.fieldKey)
                        TableFieldInputRow(
                            field: field,
                            values: $fieldValues,
                            dateRangeEnds: $dateRangeEnds,
                            idPrefix: "tables_form_field",
                            isRequiredOverride: isRequired
                        )
                    }

                    ToneButton(
                        config.submitLabel,
                        systemImage: "paperplane",
                        variant: .primary,
                        isLoading: isSubmitting,
                        fullWidth: true,
                        accessibilityIdentifier: "tables_form_submit_btn"
                    ) {
                        Task { await submit() }
                    }
                    .padding(.top, ToneTokens.Spacing.space2)
                }
            }
        }
    }

    private func submit() async {
        guard !isSubmitting else { return }
        let missing = formFields.compactMap { field -> String? in
            let required = field.required || config.requiredFieldKeys.contains(field.fieldKey)
            guard required else { return nil }
            let val = (fieldValues[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return val.isEmpty ? field.name : nil
        }
        if !missing.isEmpty {
            missingFieldNames = missing
            return
        }
        missingFieldNames = []
        submitError = nil
        isSubmitting = true

        let err = await viewModel.submitFormRecord(values: fieldValues, dateRangeEnds: dateRangeEnds)
        isSubmitting = false
        if let err {
            submitError = err
        } else {
            submittedSuccess = true
        }
    }
}
