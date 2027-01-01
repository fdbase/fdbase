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
            set: { if !$0 { viewModel.cancelDeleteRecord() } }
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
                            if record.parentRecordID != nil {
                                ToneBadge("子记录", tone: .info)
                            }
                        }

                        ForEach(viewModel.orderedFields) { field in
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                                Text(field.name)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                TablesFieldCellView(
                                    record: record,
                                    field: field,
                                    compact: false,
                                    isBusy: viewModel.isCellBusy(recordID: record.id, fieldKey: field.fieldKey),
                                    onTriggerButton: field.strongFieldType == .button ? {
                                        Task<Void, Never> { await viewModel.triggerButton(record: record, field: field) }
                                    } : nil,
                                    onAiFill: field.strongFieldType == .aiField ? {
                                        Task<Void, Never> { await viewModel.aiFill(record: record, field: field) }
                                    } : nil,
                                    onUpdateRating: field.strongFieldType == .rating ? { rating in
                                        Task<Void, Never> { await viewModel.updateSingleField(record: record, field: field, value: .int(Int64(rating))) }
                                    } : nil
                                )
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

                        if viewModel.activeView.isHierarchyEnabled {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                ToneButton("添加子记录", systemImage: "plus.square.on.square", variant: .secondary, fullWidth: true) {
                                    viewModel.selectedRecord = nil
                                    viewModel.presentCreateSheet(parentRecordID: record.id)
                                }
                                if record.parentRecordID != nil {
                                    ToneButton("移至顶层", systemImage: "arrow.up.left", variant: .secondary, fullWidth: true) {
                                        Task { await viewModel.unnestRecord(record) }
                                    }
                                }
                            }
                        }

                        HStack(spacing: ToneTokens.Spacing.space2) {
                            ToneButton("编辑记录", systemImage: "pencil", variant: .primary, fullWidth: true, accessibilityIdentifier: "tables_edit_record_btn") {
                                viewModel.presentEditSheet(for: record)
                            }
                            ToneButton("删除记录", systemImage: "trash", variant: .dangerOutline, isLoading: viewModel.isDeletingRecord, fullWidth: true, accessibilityIdentifier: "tables_delete_record_btn") {
                                viewModel.requestDeleteRecord(record)
                            }
                        }
                        .padding(.top, ToneTokens.Spacing.space2)
                    }
                }
            }
        }
        .alert("确认删除记录", isPresented: deleteAlertPresented) {
            Button("取消", role: .cancel) { viewModel.cancelDeleteRecord() }
            Button("删除", role: .destructive) { Task { await viewModel.confirmDeleteRecord() } }
        } message: {
            Text("删除「\(viewModel.primaryDisplayTitle(for: record))」后无法恢复。")
        }
    }
}

struct TableCreateRecordSheet: View {
    @Bindable var viewModel: TablesViewModel

    var body: some View {
        ToneSheet(
            title: viewModel.draftParentRecordID == nil ? "新建记录" : "添加子记录",
            onClose: { viewModel.isCreateSheetPresented = false }
        ) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if let error = viewModel.createRecordError {
                        ToneHumanErrorView(error: error)
                    }

                    let primaryFields = Array(viewModel.editableFields.prefix(5))
                    let advancedFields = Array(viewModel.editableFields.dropFirst(5))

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
                        idPrefix: "tables_edit_field",
                        isAiFilling: viewModel.editingRecord.map { viewModel.isCellBusy(recordID: $0.id, fieldKey: field.fieldKey) } ?? false,
                        onAiFill: (field.strongFieldType == .aiField && viewModel.editingRecord != nil) ? {
                            if let rec = viewModel.editingRecord {
                                Task<Void, Never> { await viewModel.aiFill(record: rec, field: field) }
                            }
                        } : nil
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

struct TableAddFieldSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    @State private var name: String = ""
    @State private var selectedType: StrongFieldType = .text
    @State private var required: Bool = false
    @State private var optionsCSV: String = ""
    @State private var aiPrompt: String = ""

    var body: some View {
        ToneSheet(title: "新增字段", onClose: { viewModel.isAddFieldSheetPresented = false }) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if let error = viewModel.createFieldError {
                        ToneHumanErrorView(error: error)
                    }

                    ToneTextField(
                        label: "字段名称",
                        placeholder: "例如：预算金额、进度、评分",
                        text: $name,
                        accessibilityIdentifier: "tables_add_field_name"
                    )

                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                        Text("字段类型（共 \(StrongFieldType.allCases.count) 种）")
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        Menu {
                            ForEach(StrongFieldType.allCases, id: \.self) { fieldType in
                                Button {
                                    selectedType = fieldType
                                } label: {
                                    Label(fieldType.displayName, systemImage: fieldType.systemImage)
                                }
                            }
                        } label: {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                Image(systemName: selectedType.systemImage)
                                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                                Text(selectedType.displayName)
                                    .toneFont(.base, weight: .medium)
                                Spacer()
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                            }
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .frame(maxWidth: .infinity, minHeight: ToneTokens.TouchTargets.iosMinPt)
                            .background(theme.colors.bgInput.color(for: colorScheme))
                            .toneClipped(.md)
                            .toneBorder(theme.colors.borderStrong.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
                        }
                        .accessibilityLabel("字段类型")
                    }

                    if selectedType == .select || selectedType == .multiSelect || selectedType == .stage {
                        ToneTextField(
                            label: "选项列表（逗号分隔）",
                            placeholder: "待开始, 进行中, 已完成",
                            text: $optionsCSV
                        )
                    }

                    if selectedType == .aiField {
                        ToneTextField(
                            label: "AI 提示词",
                            placeholder: "根据当前行内容自动总结要点",
                            text: $aiPrompt,
                            isMultiline: true
                        )
                    }

                    Toggle("设为必填字段", isOn: $required)
                        .tint(theme.colors.primary.color(for: colorScheme))
                        .padding(.horizontal, ToneTokens.Spacing.space3)
                        .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                        .background(theme.colors.bgInput.color(for: colorScheme))
                        .toneClipped(.md)

                    ToneButton(
                        "创建字段",
                        variant: .primary,
                        isLoading: viewModel.isCreatingField,
                        isDisabled: name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        fullWidth: true,
                        accessibilityIdentifier: "tables_add_field_submit"
                    ) {
                        var extra: [String: AnyJSONValue] = [:]
                        if selectedType == .select || selectedType == .multiSelect || selectedType == .stage {
                            let labels = TablesViewModel.multiSelectValues(from: optionsCSV)
                            if !labels.isEmpty {
                                extra["options"] = .array(labels.map { .object(["label": .string($0)]) })
                            }
                        }
                        if selectedType == .aiField {
                            let prompt = aiPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
                            extra["prompt"] = .string(prompt.isEmpty ? "根据记录内容生成摘要" : prompt)
                        }
                        Task {
                            _ = await viewModel.createField(
                                name: name,
                                strongType: selectedType,
                                extraOptions: extra,
                                required: required
                            )
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}
