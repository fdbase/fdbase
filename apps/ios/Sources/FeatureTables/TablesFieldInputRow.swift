import FDBCore
import SwiftUI
import ToneUI

/// Native Tone UI form input control supporting all writable `StrongFieldType` variants.
struct TableFieldInputRow: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let field: TableField
    @Binding var values: [String: String]
    @Binding var dateRangeEnds: [String: String]
    let idPrefix: String
    var isRequiredOverride: Bool = false
    var isAiFilling: Bool = false
    var onAiFill: (() -> Void)?

    private var labelText: String {
        (field.required || isRequiredOverride) ? "\(field.name) *" : field.name
    }

    var body: some View {
        let fieldID = "\(idPrefix)_\(field.fieldKey)"

        switch field.strongFieldType {
        case .boolean:
            checkboxFieldInput(accessibilityID: fieldID)
        case .select where !field.selectChoices.isEmpty:
            singleSelectFieldInput(accessibilityID: fieldID)
        case .stage where !field.selectChoices.isEmpty:
            stageFieldInput(accessibilityID: fieldID)
        case .multiSelect where !field.selectChoices.isEmpty:
            multiSelectFieldInput(accessibilityID: fieldID)
        case .dateRange:
            dateRangeFieldInput(includeTime: field.dateRangeIncludesTime, accessibilityID: fieldID)
        case .date:
            dateFieldInput(includeTime: false, accessibilityID: fieldID)
        case .rating:
            ratingFieldInput(accessibilityID: fieldID)
        case .progress:
            progressFieldInput(accessibilityID: fieldID)
        case .currency:
            currencyFieldInput(accessibilityID: fieldID)
        case .number:
            ToneTextField(label: labelText, placeholder: "请输入数值", text: stringBinding, accessibilityIdentifier: fieldID)
                .autocorrectionDisabled()
                #if os(iOS)
                .keyboardType(.decimalPad)
                #endif
        case .email:
            ToneTextField(label: labelText, placeholder: "请输入邮箱地址", text: stringBinding, accessibilityIdentifier: fieldID)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.emailAddress)
                #endif
        case .url:
            ToneTextField(label: labelText, placeholder: "请输入网址", text: stringBinding, accessibilityIdentifier: fieldID)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.URL)
                #endif
        case .phone:
            ToneTextField(label: labelText, placeholder: "请输入电话号码", text: stringBinding, accessibilityIdentifier: fieldID)
                #if os(iOS)
                .keyboardType(.phonePad)
                #endif
        case .barcode:
            ToneTextField(label: labelText, placeholder: "输入条码或二维码编号", text: stringBinding, accessibilityIdentifier: fieldID)
                .autocorrectionDisabled()
        case .location:
            ToneTextField(
                label: labelText,
                placeholder: "地址（可选附带 | 纬度, 经度）",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
        case .attachment:
            ToneTextField(
                label: labelText,
                placeholder: "每行一项：文件名|https://... 或直接粘贴链接",
                text: stringBinding,
                isMultiline: true,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
        case .member, .relation, .biRelation, .group:
            let kindLabel: String = switch field.strongFieldType {
            case .member: "成员"
            case .group: "群组"
            default: "关联记录"
            }
            ToneTextField(
                label: labelText,
                placeholder: field.allowsMultipleValues ? "输入\(kindLabel)标识（逗号分隔）" : "输入\(kindLabel)标识",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
        case .aiField:
            aiFieldInput(accessibilityID: fieldID)
        default:
            ToneTextField(
                label: labelText,
                placeholder: field.selectChoices.isEmpty ? "请输入\(field.name)" : field.selectChoices.joined(separator: " / "),
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
        }
    }

    private var stringBinding: Binding<String> {
        Binding(
            get: { values[field.fieldKey] ?? "" },
            set: { values[field.fieldKey] = $0 }
        )
    }

    private func aiFieldInput(accessibilityID: String) -> some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(labelText)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                Spacer()
                if let onAiFill {
                    ToneButton("AI 填充", systemImage: "sparkles", variant: .secondary, isLoading: isAiFilling) {
                        onAiFill()
                    }
                }
            }
            ToneTextField(
                placeholder: field.aiFieldPrompt.isEmpty ? "输入内容或点击 AI 填充" : field.aiFieldPrompt,
                text: stringBinding,
                isMultiline: true,
                accessibilityIdentifier: accessibilityID
            )
        }
    }

    private func currencyFieldInput(accessibilityID: String) -> some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            Text("\(labelText)（\(field.currencySymbol)）")
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            ToneTextField(
                placeholder: "请输入金额",
                text: stringBinding,
                accessibilityIdentifier: accessibilityID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .keyboardType(.decimalPad)
            #endif
        }
    }

    private func progressFieldInput(accessibilityID: String) -> some View {
        let minVal = field.progressMin
        let maxVal = field.progressMax
        let current = Double((values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)) ?? minVal
        let clamped = min(max(current, minVal), maxVal)
        let sliderBinding = Binding<Double>(
            get: { clamped },
            set: { newVal in values[field.fieldKey] = String(Int(newVal.rounded())) }
        )
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(labelText)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                Spacer()
                Text("\(Int(clamped.rounded())) / \(Int(maxVal.rounded()))")
                    .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }
            Slider(value: sliderBinding, in: minVal...maxVal, step: 1)
                .tint(theme.colors.successSolid.color(for: colorScheme))
                .accessibilityIdentifier(accessibilityID)
        }
        .padding(.horizontal, ToneTokens.Spacing.space3)
        .padding(.vertical, ToneTokens.Spacing.space2)
        .background(theme.colors.bgInput.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
    }

    private func ratingFieldInput(accessibilityID: String) -> some View {
        let current = Int(Double(values[field.fieldKey] ?? "")?.rounded() ?? 0)
        let maxRating = field.ratingMax
        let iconBase = field.ratingIcon
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(labelText)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                Spacer()
                Text("\(current)/\(maxRating)")
                    .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }
            HStack(spacing: ToneTokens.Spacing.space1) {
                ForEach(1...maxRating, id: \.self) { idx in
                    let filled = idx <= current
                    Button {
                        values[field.fieldKey] = idx == current ? "0" : "\(idx)"
                    } label: {
                        Image(systemName: filled ? "\(iconBase).fill" : iconBase)
                            .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .medium))
                            .foregroundStyle(
                                filled
                                    ? theme.colors.warning.color(for: colorScheme)
                                    : theme.colors.inkFaint.color(for: colorScheme)
                            )
                            .frame(minWidth: ToneTokens.TouchTargets.iosMinPt, minHeight: ToneTokens.TouchTargets.iosMinPt)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(field.name) \(idx) 分")
                }
            }
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func stageFieldInput(accessibilityID: String) -> some View {
        let current = (values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            Text(labelText)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(field.selectChoices, id: \.self) { stage in
                        ToneChip(stage, isSelected: current == stage) {
                            values[field.fieldKey] = current == stage ? "" : stage
                        }
                    }
                }
            }
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func checkboxFieldInput(accessibilityID: String) -> some View {
        let boolBinding = Binding<Bool>(
            get: { TablesViewModel.isTruthyCheckbox(values[field.fieldKey]) },
            set: { values[field.fieldKey] = $0 ? "true" : "false" }
        )
        return Toggle(isOn: boolBinding) {
            Text(labelText)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
        }
        .tint(theme.colors.primary.color(for: colorScheme))
        .padding(.horizontal, ToneTokens.Spacing.space3)
        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
        .background(theme.colors.bgInput.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
        .accessibilityIdentifier(accessibilityID)
    }

    private func singleSelectFieldInput(accessibilityID: String) -> some View {
        let currentValue = (values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            Text(labelText)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            Menu {
                if !currentValue.isEmpty {
                    Button("清除选择") { values[field.fieldKey] = "" }
                }
                ForEach(field.selectChoices, id: \.self) { choice in
                    Button {
                        values[field.fieldKey] = choice
                    } label: {
                        if currentValue == choice {
                            Label(choice, systemImage: "checkmark")
                        } else {
                            Text(choice)
                        }
                    }
                }
            } label: {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(currentValue.isEmpty ? "请选择\(field.name)" : currentValue)
                        .toneFont(.base, weight: .regular)
                        .foregroundStyle(
                            currentValue.isEmpty
                                ? theme.colors.inkMuted.color(for: colorScheme)
                                : theme.colors.ink.color(for: colorScheme)
                        )
                        .lineLimit(1)
                    Spacer(minLength: ToneTokens.Spacing.space2)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
                .padding(.horizontal, ToneTokens.Spacing.space3)
                .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                .background(theme.colors.bgInput.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(
                    theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.md,
                    lineWidth: 1.0
                )
            }
            .accessibilityLabel(field.name)
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func multiSelectFieldInput(accessibilityID: String) -> some View {
        let selected = Set(TablesViewModel.multiSelectValues(from: values[field.fieldKey]))
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            Text(labelText)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(field.selectChoices, id: \.self) { choice in
                        ToneChip(choice, isSelected: selected.contains(choice)) {
                            values[field.fieldKey] = TablesViewModel.toggleMultiSelectChoice(choice, in: values[field.fieldKey])
                        }
                    }
                }
            }
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func dateFieldInput(includeTime: Bool, accessibilityID: String) -> some View {
        let rawValue = (values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let dateBinding = Binding<Date>(
            get: { TablesViewModel.parseDraftDate(rawValue) ?? Date() },
            set: { values[field.fieldKey] = TablesViewModel.formatDraftDate($0, includeTime: includeTime) }
        )
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(labelText)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                Spacer()
                if !rawValue.isEmpty {
                    Button("清除") { values[field.fieldKey] = "" }
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
            DatePicker(field.name, selection: dateBinding, displayedComponents: includeTime ? [.date, .hourAndMinute] : [.date])
                .labelsHidden()
                .tint(theme.colors.primary.color(for: colorScheme))
                .padding(.horizontal, ToneTokens.Spacing.space3)
                .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                .background(theme.colors.bgInput.color(for: colorScheme))
                .toneClipped(.md)
                .toneBorder(
                    theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.md,
                    lineWidth: 1.0
                )
                .accessibilityLabel(field.name)
                .accessibilityIdentifier(accessibilityID)
        }
    }

    private func dateRangeFieldInput(includeTime: Bool, accessibilityID: String) -> some View {
        let rawStart = (values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawEnd = (dateRangeEnds[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let startBinding = Binding<Date>(
            get: { TablesViewModel.parseDraftDate(rawStart) ?? Date() },
            set: { values[field.fieldKey] = TablesViewModel.formatDraftDate($0, includeTime: includeTime) }
        )
        let endBinding = Binding<Date>(
            get: { TablesViewModel.parseDraftDate(rawEnd) ?? TablesViewModel.parseDraftDate(rawStart) ?? Date() },
            set: { dateRangeEnds[field.fieldKey] = TablesViewModel.formatDraftDate($0, includeTime: includeTime) }
        )
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(labelText)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                Spacer()
                if !rawStart.isEmpty || !rawEnd.isEmpty {
                    Button("清除") {
                        values[field.fieldKey] = ""
                        dateRangeEnds[field.fieldKey] = ""
                    }
                    .toneFont(.xs, weight: .medium)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
            HStack(spacing: ToneTokens.Spacing.space2) {
                dateRangePartPicker(label: "开始", pickerLabel: "\(field.name)开始", binding: startBinding, includeTime: includeTime)
                dateRangePartPicker(label: "结束", pickerLabel: "\(field.name)结束", binding: endBinding, includeTime: includeTime)
            }
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func dateRangePartPicker(label: String, pickerLabel: String, binding: Binding<Date>, includeTime: Bool) -> some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
            Text(label)
                .toneFont(.xs, weight: .regular)
                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            DatePicker(pickerLabel, selection: binding, displayedComponents: includeTime ? [.date, .hourAndMinute] : [.date])
                .labelsHidden()
                .tint(theme.colors.primary.color(for: colorScheme))
        }
        .padding(.horizontal, ToneTokens.Spacing.space2)
        .padding(.vertical, ToneTokens.Spacing.space2)
        .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
        .background(theme.colors.bgInput.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(
            theme.colors.controlBorderColor(hasError: false, for: colorScheme, contrast: colorSchemeContrast),
            radius: ToneTokens.Radii.md,
            lineWidth: 1.0
        )
    }
}
