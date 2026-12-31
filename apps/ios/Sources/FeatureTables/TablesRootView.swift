import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Multi-Dimensional Tables explorer supporting mobile Card view &
/// compact horizontally scrollable Grid view, search/sort controls, record detail sheet,
/// and quick record creation.
public struct TablesRootView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    private let viewModel: TablesViewModel?
    private let initialSpaceSlug: String?
    private let initialTableID: String?
    private let onNavigateBack: (() -> Void)?

    public init(
        viewModel: TablesViewModel? = nil,
        initialSpaceSlug: String? = nil,
        initialTableID: String? = nil,
        onNavigateBack: (() -> Void)? = nil
    ) {
        self.viewModel = viewModel
        self.initialSpaceSlug = initialSpaceSlug
        self.initialTableID = initialTableID
        self.onNavigateBack = onNavigateBack
    }

    public var body: some View {
        if let viewModel {
            TablesContentView(
                viewModel: viewModel,
                initialSpaceSlug: initialSpaceSlug,
                initialTableID: initialTableID,
                onNavigateBack: onNavigateBack
            )
        } else {
            VStack(spacing: 0) {
                ToneHeaderBar(title: "多维表")
                Spacer()
                ToneEmptyState(
                    systemImage: "tablecells",
                    title: "多维表已就绪",
                    message: "连接工作区后可按卡片或紧凑表格浏览并录入业务记录。"
                )
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(theme.colors.bg.color(for: colorScheme))
        }
    }
}

private struct TablesContentView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let initialSpaceSlug: String?
    let initialTableID: String?
    let onNavigateBack: (() -> Void)?

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: viewModel.pane == .detail ? (viewModel.activeSchema?.table.name ?? "多维表") : "多维表",
                subtitle: viewModel.pane == .detail ? "共 \(viewModel.totalRecords) 条记录" : nil,
                leading: {
                    ToneIconButton(
                        systemImage: "chevron.left",
                        accessibilityLabel: "返回"
                    ) {
                        if !viewModel.navigateUp() {
                            onNavigateBack?()
                        }
                    }
                    .accessibilityIdentifier("tables_back_btn")
                },
                trailing: {
                    HStack(spacing: ToneTokens.Spacing.space1) {
                        if viewModel.pane == .detail {
                            ToneIconButton(
                                systemImage: "plus",
                                accessibilityLabel: "新建记录"
                            ) {
                                viewModel.presentCreateSheet()
                            }
                            .accessibilityIdentifier("tables_create_btn")
                        }
                        ToneIconButton(
                            systemImage: "arrow.clockwise",
                            accessibilityLabel: "刷新",
                            isDisabled: viewModel.isLoading
                        ) {
                            Task {
                                if viewModel.pane == .detail {
                                    await viewModel.refreshRecords()
                                } else {
                                    await viewModel.loadTables(spaceSlug: viewModel.selectedSpaceSlug)
                                }
                            }
                        }
                        .accessibilityIdentifier("tables_refresh_btn")
                    }
                }
            )

            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if let error = viewModel.error {
                        ToneHumanErrorView(error: error) {
                            viewModel.clearError()
                            Task {
                                if viewModel.pane == .detail {
                                    await viewModel.refreshRecords()
                                } else {
                                    await viewModel.loadTables(spaceSlug: viewModel.selectedSpaceSlug)
                                }
                            }
                        }
                    }

                    switch viewModel.pane {
                    case .list:
                        tablesListContent
                    case .detail:
                        tableDetailContent
                    }
                }
                .padding(.horizontal, ToneTokens.Spacing.space4)
                .padding(.vertical, ToneTokens.Spacing.space4)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                if viewModel.pane == .detail {
                    await viewModel.refreshRecords()
                } else {
                    await viewModel.loadTables(spaceSlug: viewModel.selectedSpaceSlug)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneInteractivePopEnabled()
        .task(id: "\(initialSpaceSlug ?? "")::\(initialTableID ?? "")") {
            if viewModel.tables.isEmpty && !viewModel.isLoading {
                await viewModel.loadTables(spaceSlug: initialSpaceSlug, initialTableID: initialTableID)
            }
        }
        .sheet(item: $viewModel.selectedRecord) { record in
            TableRecordDetailSheet(
                record: record,
                title: viewModel.primaryDisplayTitle(for: record),
                fields: viewModel.orderedFields,
                onClose: { viewModel.selectedRecord = nil }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $viewModel.isCreateSheetPresented) {
            TableCreateRecordSheet(viewModel: viewModel)
                .presentationDetents([.large])
        }
    }

    @ViewBuilder
    private var tablesListContent: some View {
        if !viewModel.spaces.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ToneChip("全部空间", isSelected: viewModel.selectedSpaceSlug == nil) {
                        Task { await viewModel.loadTables(spaceSlug: nil) }
                    }
                    ForEach(viewModel.spaces) { space in
                        ToneChip(
                            space.name.isEmpty ? space.slug : space.name,
                            isSelected: viewModel.selectedSpaceSlug == space.slug
                        ) {
                            Task { await viewModel.loadTables(spaceSlug: space.slug) }
                        }
                    }
                }
            }
        }

        if viewModel.isLoading && viewModel.tables.isEmpty {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在加载多维表…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if viewModel.tables.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "tablecells",
                    title: "暂无多维表",
                    message: "当前空间还没有创建业务数据表。"
                )
            }
        } else {
            ToneCard(padding: 0) {
                LazyVStack(spacing: 0) {
                    ForEach(Array(viewModel.tables.enumerated()), id: \.element.id) { index, table in
                        if index > 0 {
                            ToneDivider(subtle: true)
                                .padding(.leading, ToneTokens.Spacing.space4)
                        }
                        Button {
                            Task { await viewModel.openTable(table) }
                        } label: {
                            HStack(spacing: ToneTokens.Spacing.space3) {
                                Image(systemName: "tablecells")
                                    .font(.system(size: ToneTokens.TouchTargets.iconMd, weight: .medium))
                                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                    .frame(width: ToneTokens.TouchTargets.iconLg)

                                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                                    Text(table.name.isEmpty ? table.slug : table.name)
                                        .toneFont(.base, weight: .medium)
                                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                        .lineLimit(1)

                                    if !table.description.isEmpty {
                                        Text(table.description)
                                            .toneFont(.caption, weight: .regular)
                                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                            .lineLimit(1)
                                    }
                                }

                                Spacer(minLength: ToneTokens.Spacing.space2)

                                Image(systemName: "chevron.right")
                                    .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                    .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                            }
                            .padding(.horizontal, ToneTokens.Spacing.space4)
                            .padding(.vertical, ToneTokens.Spacing.space3)
                            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("table_row_\(table.id)")
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var tableDetailContent: some View {
        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneSegmentedControl(
                options: TablesDisplayMode.allCases,
                selection: $viewModel.displayMode
            ) { mode in
                mode.title
            }
            .accessibilityIdentifier("tables_mode_picker")
            Spacer()
        }

        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneTextField(
                placeholder: "筛选当前表记录",
                text: $viewModel.searchQuery,
                accessibilityIdentifier: "tables_search_input"
            )
            .onSubmit {
                Task { await viewModel.refreshRecords() }
            }

            ToneButton(
                "筛选",
                variant: .secondary,
                accessibilityIdentifier: "tables_filter_btn"
            ) {
                Task { await viewModel.refreshRecords() }
            }
        }

        if !viewModel.orderedFields.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(viewModel.orderedFields.prefix(6)) { field in
                        let isSorted = viewModel.sortFieldKey == field.fieldKey
                        let suffix = isSorted ? (viewModel.sortDescending ? " ↓" : " ↑") : ""
                        ToneChip("\(field.name)\(suffix)", isSelected: isSorted) {
                            Task { await viewModel.toggleSort(fieldKey: field.fieldKey) }
                        }
                    }
                }
            }
        }

        if viewModel.isLoading && viewModel.records.isEmpty {
            ToneCard {
                HStack(spacing: ToneTokens.Spacing.space3) {
                    ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                    Text("正在加载记录…")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                }
            }
        } else if viewModel.records.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "tray",
                    title: "暂无匹配记录",
                    message: "点击右上角新增一条记录，或调整筛选条件。",
                    actionTitle: "新建记录"
                ) {
                    viewModel.presentCreateSheet()
                }
            }
        } else {
            switch viewModel.displayMode {
            case .cards:
                mobileCardsView
            case .grid:
                mobileCompactGridView
            }

            if viewModel.nextCursor != nil {
                ToneButton(
                    "加载更多",
                    variant: .secondary,
                    isLoading: viewModel.isLoadingMore,
                    fullWidth: true
                ) {
                    Task { await viewModel.loadMoreRecords() }
                }
            }
        }
    }

    private var mobileCardsView: some View {
        LazyVStack(spacing: ToneTokens.Spacing.space3) {
            ForEach(viewModel.records) { record in
                Button {
                    viewModel.selectedRecord = record
                } label: {
                    ToneCard {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                Text(viewModel.primaryDisplayTitle(for: record))
                                    .toneFont(.base, weight: .semibold)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                                Spacer()
                                if record.autoNumber > 0 {
                                    ToneBadge("#\(record.autoNumber)", tone: .neutral)
                                }
                            }

                            let previewFields = Array(viewModel.orderedFields.prefix(4))
                            ForEach(previewFields) { field in
                                HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space2) {
                                    Text(field.name)
                                        .toneFont(.xs, weight: .medium)
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                        .frame(width: 88, alignment: .leading)
                                        .lineLimit(1)
                                    Text(record.formattedValue(for: field))
                                        .toneFont(.sm, weight: .regular, monospacedDigits: true)
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                        .lineLimit(1)
                                    Spacer(minLength: 0)
                                }
                            }
                        }
                    }
                }
                .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                .accessibilityIdentifier("table_card_\(record.id)")
            }
        }
    }

    private var mobileCompactGridView: some View {
        let visibleFields = Array(viewModel.orderedFields.prefix(8))
        let frozenField = visibleFields.first
        let scrollingFields = Array(visibleFields.dropFirst())
        let headerHeight: CGFloat = 38
        let rowHeight: CGFloat = ToneTokens.TouchTargets.iosMinPt

        return ToneCard(padding: 0) {
            HStack(alignment: .top, spacing: 0) {
                if let firstField = frozenField {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(firstField.name)
                            .toneFont(.xs, weight: .semibold)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            .lineLimit(1)
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .frame(width: 132, height: headerHeight, alignment: .leading)
                            .background(theme.colors.bgSubtle.color(for: colorScheme))

                        ToneDivider()

                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(viewModel.records.enumerated()), id: \.element.id) { index, record in
                                if index > 0 {
                                    ToneDivider(subtle: true)
                                }
                                Button {
                                    viewModel.selectedRecord = record
                                } label: {
                                    Text(record.formattedValue(for: firstField))
                                        .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                        .lineLimit(1)
                                        .padding(.horizontal, ToneTokens.Spacing.space3)
                                        .frame(width: 132, height: rowHeight, alignment: .leading)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if !scrollingFields.isEmpty {
                        Rectangle()
                            .fill(theme.colors.border.color(for: colorScheme))
                            .frame(width: 0.5)
                    }
                }

                if !scrollingFields.isEmpty {
                    ScrollView(.horizontal, showsIndicators: true) {
                        VStack(alignment: .leading, spacing: 0) {
                            HStack(spacing: 0) {
                                ForEach(scrollingFields) { field in
                                    Text(field.name)
                                        .toneFont(.xs, weight: .semibold)
                                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                        .lineLimit(1)
                                        .padding(.horizontal, ToneTokens.Spacing.space3)
                                        .frame(width: 132, height: headerHeight, alignment: .leading)
                                }
                            }
                            .background(theme.colors.bgSubtle.color(for: colorScheme))

                            ToneDivider()

                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(viewModel.records.enumerated()), id: \.element.id) { index, record in
                                    if index > 0 {
                                        ToneDivider(subtle: true)
                                    }
                                    Button {
                                        viewModel.selectedRecord = record
                                    } label: {
                                        HStack(spacing: 0) {
                                            ForEach(scrollingFields) { field in
                                                Text(record.formattedValue(for: field))
                                                    .toneFont(.sm, weight: .regular, monospacedDigits: true)
                                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                                    .lineLimit(1)
                                                    .padding(.horizontal, ToneTokens.Spacing.space3)
                                                    .frame(width: 132, height: rowHeight, alignment: .leading)
                                            }
                                        }
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct TableRecordDetailSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let record: TableRecord
    let title: String
    let fields: [TableField]
    let onClose: () -> Void

    var body: some View {
        ToneSheet(title: title, onClose: onClose) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    if record.autoNumber > 0 {
                        ToneBadge("编号 #\(record.autoNumber)", tone: .neutral)
                    }

                    ForEach(fields) { field in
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
                }
            }
        }
    }
}

private struct TableCreateRecordSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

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
                        fieldInput(for: field)
                    }

                    if !advancedFields.isEmpty {
                        ToneL2Disclosure(title: "更多字段（\(advancedFields.count) 项）") {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                                ForEach(advancedFields) { field in
                                    fieldInput(for: field)
                                }
                            }
                        }
                    }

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

    @ViewBuilder
    private func fieldInput(for field: TableField) -> some View {
        let normalizedType = field.type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let fieldID = "tables_field_\(field.fieldKey)"

        switch normalizedType {
        case "checkbox", "bool", "boolean":
            checkboxFieldInput(field: field, accessibilityID: fieldID)

        case "single_select" where !field.selectChoices.isEmpty,
             "select" where !field.selectChoices.isEmpty:
            singleSelectFieldInput(field: field, accessibilityID: fieldID)

        case "multi_select" where !field.selectChoices.isEmpty:
            multiSelectFieldInput(field: field, accessibilityID: fieldID)

        case "date", "datetime", "timestamp":
            dateFieldInput(
                field: field,
                includeTime: normalizedType != "date",
                accessibilityID: fieldID
            )

        case "number", "currency", "percent", "int", "integer", "float", "double", "decimal":
            let binding = stringBinding(for: field)
            ToneTextField(
                label: field.name,
                placeholder: "请输入数值",
                text: binding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .keyboardType(.decimalPad)
            #endif

        case "email":
            let binding = stringBinding(for: field)
            ToneTextField(
                label: field.name,
                placeholder: "请输入邮箱地址",
                text: binding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.emailAddress)
            #endif

        case "url":
            let binding = stringBinding(for: field)
            ToneTextField(
                label: field.name,
                placeholder: "请输入网址",
                text: binding,
                accessibilityIdentifier: fieldID
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
            #endif

        case "phone":
            let binding = stringBinding(for: field)
            ToneTextField(
                label: field.name,
                placeholder: "请输入电话号码",
                text: binding,
                accessibilityIdentifier: fieldID
            )
            #if os(iOS)
            .keyboardType(.phonePad)
            #endif

        default:
            let binding = stringBinding(for: field)
            ToneTextField(
                label: field.name,
                placeholder: field.selectChoices.isEmpty ? "请输入\(field.name)" : field.selectChoices.joined(separator: " / "),
                text: binding,
                isMultiline: normalizedType == "long_text",
                accessibilityIdentifier: fieldID
            )
        }
    }

    private func stringBinding(for field: TableField) -> Binding<String> {
        Binding<String>(
            get: { viewModel.draftFieldValues[field.fieldKey] ?? "" },
            set: { viewModel.draftFieldValues[field.fieldKey] = $0 }
        )
    }

    private func checkboxFieldInput(field: TableField, accessibilityID: String) -> some View {
        let boolBinding = Binding<Bool>(
            get: { TablesViewModel.isTruthyCheckbox(viewModel.draftFieldValues[field.fieldKey]) },
            set: { viewModel.draftFieldValues[field.fieldKey] = $0 ? "true" : "false" }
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

    private func singleSelectFieldInput(field: TableField, accessibilityID: String) -> some View {
        let currentValue = (viewModel.draftFieldValues[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            Text(field.name)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

            Menu {
                if !currentValue.isEmpty {
                    Button("清除选择") {
                        viewModel.draftFieldValues[field.fieldKey] = ""
                    }
                }
                ForEach(field.selectChoices, id: \.self) { choice in
                    Button {
                        viewModel.draftFieldValues[field.fieldKey] = choice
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

    private func multiSelectFieldInput(field: TableField, accessibilityID: String) -> some View {
        let selected = Set(TablesViewModel.multiSelectValues(from: viewModel.draftFieldValues[field.fieldKey]))
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
            Text(field.name)
                .toneFont(.sm, weight: .medium)
                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(field.selectChoices, id: \.self) { choice in
                        ToneChip(choice, isSelected: selected.contains(choice)) {
                            viewModel.draftFieldValues[field.fieldKey] = TablesViewModel.toggleMultiSelectChoice(
                                choice,
                                in: viewModel.draftFieldValues[field.fieldKey]
                            )
                        }
                    }
                }
            }
            .accessibilityIdentifier(accessibilityID)
        }
    }

    private func dateFieldInput(field: TableField, includeTime: Bool, accessibilityID: String) -> some View {
        let rawValue = (viewModel.draftFieldValues[field.fieldKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDate = !rawValue.isEmpty
        let dateBinding = Binding<Date>(
            get: { TablesViewModel.parseDraftDate(rawValue) ?? Date() },
            set: { newDate in
                viewModel.draftFieldValues[field.fieldKey] = TablesViewModel.formatDraftDate(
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
                        viewModel.draftFieldValues[field.fieldKey] = ""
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
}
