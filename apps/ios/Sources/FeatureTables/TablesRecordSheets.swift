import FDBCore
import SwiftUI
import ToneIR
import ToneUI

struct TableRecordDetailSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let record: TableRecord

    private var isEditingThisRecord: Bool {
        viewModel.isEditSheetPresented && viewModel.editingRecord?.id == record.id
    }

    private var deleteAlertPresented: Binding<Bool> {
        Binding(
            get: { viewModel.recordPendingDeletion?.id == record.id },
            set: { isPresented in
                if !isPresented {
                    viewModel.cancelDeleteRecord()
                }
            }
        )
    }

    var body: some View {
        let title = isEditingThisRecord ? "编辑记录" : viewModel.primaryDisplayTitle(for: record)
        ToneSheet(
            title: title,
            onClose: {
                if isEditingThisRecord {
                    viewModel.dismissEditSheet()
                } else {
                    viewModel.selectedRecord = nil
                }
            }
        ) {
            if isEditingThisRecord {
                TableEditRecordFormContent(viewModel: viewModel)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                        if let deleteError = viewModel.deleteRecordError {
                            ToneHumanErrorView(error: deleteError)
                        }

                        HStack(spacing: ToneTokens.Spacing.space2) {
                            if record.autoNumber > 0 {
                                ToneBadge("编号 #\(record.autoNumber)", tone: .neutral)
                            }
                            if let version = record.version {
                                ToneBadge("版本 v\(version)", tone: .neutral)
                            }
                        }

                        ForEach(viewModel.orderedFields) { field in
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                Text(field.name)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                Text(record.formattedValue(for: field))
                                    .toneFont(.base, weight: .regular, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .textSelection(.enabled)
                            }
                            ToneDivider(subtle: true)
                        }

                        let trimmedNote = record.bodyMarkdown.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmedNote.isEmpty {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                                Text("页面正文")
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                Text(trimmedNote)
                                    .toneFont(.sm, weight: .regular)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(ToneTokens.Spacing.space3)
                                    .background(theme.colors.bgSubtle.color(for: colorScheme))
                                    .toneClipped(.md)
                            }
                            ToneDivider(subtle: true)
                        }

                        HStack(spacing: ToneTokens.Spacing.space2) {
                            ToneButton(
                                "编辑记录",
                                systemImage: "pencil",
                                variant: .primary,
                                fullWidth: true,
                                accessibilityIdentifier: "tables_edit_record_btn"
                            ) {
                                viewModel.presentEditSheet(for: record)
                            }

                            ToneButton(
                                "删除记录",
                                systemImage: "trash",
                                variant: .dangerOutline,
                                isLoading: viewModel.isDeletingRecord,
                                fullWidth: true,
                                accessibilityIdentifier: "tables_delete_record_btn"
                            ) {
                                viewModel.requestDeleteRecord(record)
                            }
                        }
                        .padding(.top, ToneTokens.Spacing.space2)
                    }
                }
            }
        }
        .alert("确认删除记录", isPresented: deleteAlertPresented) {
            Button("取消", role: .cancel) {
                viewModel.cancelDeleteRecord()
            }
            Button("删除", role: .destructive) {
                Task { await viewModel.confirmDeleteRecord() }
            }
        } message: {
            Text("删除「\(viewModel.primaryDisplayTitle(for: record))」后无法恢复。")
        }
    }
}

struct TableCreateRecordSheet: View {
    @Bindable var viewModel: TablesViewModel

    var body: some View {
        ToneSheet(
            title: "新建记录",
            onClose: { viewModel.isCreateSheetPresented = false }
        ) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if let error = viewModel.createRecordError {
                        ToneHumanErrorView(error: error)
                    }

                    let primaryFields = Array(viewModel.editableFields.prefix(4))
                    let advancedFields = Array(viewModel.editableFields.dropFirst(4))

                    ForEach(primaryFields) { field in
                        TableFieldInputRow(
                            field: field,
                            values: $viewModel.draftFieldValues,
                            dateRangeEnds: $viewModel.draftDateRangeEnds,
                            idPrefix: "tables_field"
                        )
                    }

                    if !advancedFields.isEmpty {
                        ToneL2Disclosure(title: "更多字段（\(advancedFields.count) 项）") {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                                ForEach(advancedFields) { field in
                                    TableFieldInputRow(
                                        field: field,
                                        values: $viewModel.draftFieldValues,
                                        dateRangeEnds: $viewModel.draftDateRangeEnds,
                                        idPrefix: "tables_field"
                                    )
                                }
                            }
                        }
                    }

                    ToneTextField(
                        label: "页面正文（可选）",
                        placeholder: "支持输入补充说明或 Markdown 笔记",
                        text: $viewModel.draftBodyMarkdown,
                        isMultiline: true,
                        accessibilityIdentifier: "tables_create_body_markdown"
                    )

                    ToneButton(
                        "保存记录",
                        variant: .primary,
                        isLoading: viewModel.isSavingRecord,
                        fullWidth: true,
                        accessibilityIdentifier: "tables_save_record_btn"
                    ) {
                        Task { await viewModel.submitNewRecord() }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}

struct TableEditRecordFormContent: View {
    @Bindable var viewModel: TablesViewModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                if let error = viewModel.updateRecordError {
                    ToneHumanErrorView(error: error)
                }

                ForEach(viewModel.editableFields) { field in
                    TableFieldInputRow(
                        field: field,
                        values: $viewModel.editFieldValues,
                        dateRangeEnds: $viewModel.editDateRangeEnds,
                        idPrefix: "tables_edit_field"
                    )
                }

                ToneTextField(
                    label: "页面正文",
                    placeholder: "输入补充说明或 Markdown 笔记",
                    text: $viewModel.editBodyMarkdown,
                    isMultiline: true,
                    accessibilityIdentifier: "tables_edit_body_markdown"
                )

                HStack(spacing: ToneTokens.Spacing.space2) {
                    ToneButton("取消", variant: .secondary, fullWidth: true, accessibilityIdentifier: "tables_edit_cancel_btn") {
                        viewModel.dismissEditSheet()
                    }
                    ToneButton("保存修改", variant: .primary, isLoading: viewModel.isUpdatingRecord, fullWidth: true, accessibilityIdentifier: "tables_edit_save_btn") {
                        Task { await viewModel.submitEditRecord() }
                    }
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
    }
}

struct TableFieldInputRow: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let field: TableField
    @Binding var values: [String: String]
    @Binding var dateRangeEnds: [String: String]
    let idPrefix: String

    var body: some View {
        let normalizedType = field.semanticType
        let fieldID = "\(idPrefix)_\(field.fieldKey)"

        switch normalizedType {
        case "checkbox", "bool", "boolean":
            checkboxFieldInput(accessibilityID: fieldID)

        case "single_select" where !field.selectChoices.isEmpty,
             "select" where !field.selectChoices.isEmpty:
            singleSelectFieldInput(accessibilityID: fieldID)

        case "multi_select" where !field.selectChoices.isEmpty:
            multiSelectFieldInput(accessibilityID: fieldID)

        case "date_range":
            dateRangeFieldInput(
                includeTime: field.dateRangeIncludesTime,
                accessibilityID: fieldID
            )

        case "date", "datetime", "timestamp":
            dateFieldInput(
                includeTime: normalizedType != "date",
                accessibilityID: fieldID
            )

        case "number", "currency", "percent", "int", "integer", "float", "double", "decimal":
            ToneTextField(
                label: field.name,
                placeholder: "请输入数值",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .keyboardType(.decimalPad)
            #endif

        case "email":
            ToneTextField(
                label: field.name,
                placeholder: "请输入邮箱地址",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.emailAddress)
            #endif

        case "url":
            ToneTextField(
                label: field.name,
                placeholder: "请输入网址",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
            #endif

        case "phone":
            ToneTextField(
                label: field.name,
                placeholder: "请输入电话号码",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
            #if os(iOS)
            .keyboardType(.phonePad)
            #endif

        case "member", "relation":
            let kindLabel = normalizedType == "member" ? "成员" : "关联记录"
            ToneTextField(
                label: field.name,
                placeholder: field.allowsMultipleValues ? "输入\(kindLabel)标识（多个以逗号分隔）" : "输入\(kindLabel)标识",
                text: stringBinding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()

        default:
            ToneTextField(
                label: field.name,
                placeholder: field.selectChoices.isEmpty ? "请输入\(field.name)" : field.selectChoices.joined(separator: " / "),
                text: stringBinding,
                isMultiline: normalizedType == "long_text",
                accessibilityIdentifier: fieldID
            )
        }
    }

    private var stringBinding: Binding<String> {
        Binding<String>(
            get: { values[field.fieldKey] ?? "" },
            set: { values[field.fieldKey] = $0 }
        )
    }

    private func checkboxFieldInput(accessibilityID: String) -> some View {
        let boolBinding = Binding<Bool>(
            get: { TablesViewModel.isTruthyCheckbox(values[field.fieldKey]) },
            set: { values[field.fieldKey] = $0 ? "true" : "false" }
        )
        return Toggle(isOn: boolBinding) {
            Text(field.name)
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
            Text(field.name)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

            Menu {
                if !currentValue.isEmpty {
                    Button("清除选择") {
                        values[field.fieldKey] = ""
                    }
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
            Text(field.name)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(field.selectChoices, id: \.self) { choice in
                        ToneChip(choice, isSelected: selected.contains(choice)) {
                            values[field.fieldKey] = TablesViewModel.toggleMultiSelectChoice(
                                choice,
                                in: values[field.fieldKey]
                            )
                        }
                    }
                }
            }
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func dateFieldInput(includeTime: Bool, accessibilityID: String) -> some View {
        let rawValue = (values[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDate = !rawValue.isEmpty
        let dateBinding = Binding<Date>(
            get: { TablesViewModel.parseDraftDate(rawValue) ?? Date() },
            set: { newDate in
                values[field.fieldKey] = TablesViewModel.formatDraftDate(
                    newDate,
                    includeTime: includeTime
                )
            }
        )

        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(field.name)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                Spacer()
                if hasDate {
                    Button("清除") {
                        values[field.fieldKey] = ""
                    }
                    .toneFont(.xs, weight: .medium)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                } else {
                    Text("未设置")
                        .toneFont(.xs, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }

            DatePicker(
                field.name,
                selection: dateBinding,
                displayedComponents: includeTime ? [.date, .hourAndMinute] : [.date]
            )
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
            set: { newDate in
                values[field.fieldKey] = TablesViewModel.formatDraftDate(
                    newDate,
                    includeTime: includeTime
                )
            }
        )
        let endBinding = Binding<Date>(
            get: { TablesViewModel.parseDraftDate(rawEnd) ?? TablesViewModel.parseDraftDate(rawStart) ?? Date() },
            set: { newDate in
                dateRangeEnds[field.fieldKey] = TablesViewModel.formatDraftDate(
                    newDate,
                    includeTime: includeTime
                )
            }
        )

        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            HStack {
                Text(field.name)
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
                } else {
                    Text("未设置")
                        .toneFont(.xs, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }

            HStack(spacing: ToneTokens.Spacing.space2) {
                dateRangePartPicker(label: "开始", pickerLabel: "\(field.name)开始", binding: startBinding, includeTime: includeTime)
                dateRangePartPicker(label: "结束（可选）", pickerLabel: "\(field.name)结束", binding: endBinding, includeTime: includeTime)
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
