import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Multi-Dimensional Tables explorer supporting mobile Card view &
/// compact horizontally scrollable Grid view across all columns, search/sort controls,
/// record detail + edit + Row-as-Page Markdown notes + delete confirmation, and quick creation.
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

    private var standaloneEditPresented: Binding<Bool> {
        Binding(
            get: { viewModel.isEditSheetPresented && viewModel.selectedRecord == nil },
            set: { isPresented in
                if !isPresented {
                    viewModel.dismissEditSheet()
                }
            }
        )
    }

    private var standaloneDeleteAlertPresented: Binding<Bool> {
        Binding(
            get: { viewModel.recordPendingDeletion != nil && viewModel.selectedRecord == nil },
            set: { isPresented in
                if !isPresented {
                    viewModel.cancelDeleteRecord()
                }
            }
        )
    }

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
                                    await viewModel.loadTables(spaceSlug: viewModel.selectedSpaceID ?? viewModel.selectedSpaceSlug)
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
                                    await viewModel.loadTables(spaceSlug: viewModel.selectedSpaceID ?? viewModel.selectedSpaceSlug)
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
                    await viewModel.loadTables(spaceSlug: viewModel.selectedSpaceID ?? viewModel.selectedSpaceSlug)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(theme.colors.bg.color(for: colorScheme))
        .toneInteractivePopEnabled()
        .task(id: "\(initialSpaceSlug ?? "")::\(initialTableID ?? "")") {
            await viewModel.handleNavigationTarget(
                spaceSlug: initialSpaceSlug,
                tableID: initialTableID
            )
        }
        .sheet(item: $viewModel.selectedRecord) { record in
            TableRecordDetailSheet(
                viewModel: viewModel,
                record: record
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: standaloneEditPresented) {
            ToneSheet(title: "编辑记录", onClose: { viewModel.dismissEditSheet() }) {
                TableEditRecordFormContent(viewModel: viewModel)
            }
            .presentationDetents([.large])
        }
        .sheet(isPresented: $viewModel.isCreateSheetPresented) {
            TableCreateRecordSheet(viewModel: viewModel)
                .presentationDetents([.large])
        }
        .alert("确认删除记录", isPresented: standaloneDeleteAlertPresented) {
            Button("取消", role: .cancel) {
                viewModel.cancelDeleteRecord()
            }
            Button("删除", role: .destructive) {
                Task { await viewModel.confirmDeleteRecord() }
            }
        } message: {
            if let target = viewModel.recordPendingDeletion {
                Text("删除「\(viewModel.primaryDisplayTitle(for: target))」后无法恢复。")
            } else {
                Text("删除后无法恢复。")
            }
        }
    }

    @ViewBuilder
    private var tablesListContent: some View {
        if !viewModel.spaces.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ToneChip("全部空间", isSelected: viewModel.selectedSpaceID == nil && viewModel.selectedSpaceSlug == nil) {
                        Task { await viewModel.loadTables(spaceSlug: nil) }
                    }
                    ForEach(viewModel.spaces) { space in
                        ToneChip(
                            space.name.isEmpty ? space.slug : space.name,
                            isSelected: viewModel.isSpaceSelected(space)
                        ) {
                            Task { await viewModel.loadTables(spaceSlug: space.id) }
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

                                if table.recordCount > 0 {
                                    ToneBadge("\(table.recordCount) 条", tone: .neutral)
                                }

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
                    ForEach(viewModel.orderedFields) { field in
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

            if viewModel.hasMoreRecords {
                ToneButton(
                    "加载更多",
                    variant: .secondary,
                    isLoading: viewModel.isLoadingMore,
                    fullWidth: true,
                    accessibilityIdentifier: "tables_load_more_btn"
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
                                if !record.bodyMarkdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Image(systemName: "doc.text")
                                        .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                        .accessibilityHidden(true)
                                }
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
                .contextMenu {
                    Button {
                        viewModel.presentEditSheet(for: record)
                    } label: {
                        Label("编辑记录", systemImage: "pencil")
                    }
                    Button(role: .destructive) {
                        viewModel.requestDeleteRecord(record)
                    } label: {
                        Label("删除记录", systemImage: "trash")
                    }
                }
                .accessibilityIdentifier("table_card_\(record.id)")
            }
        }
    }

    private func columnWidth(for field: TableField) -> CGFloat {
        let raw = CGFloat(field.widthPx)
        guard raw > 0 else { return 136 }
        return min(max(raw, 120), 200)
    }

    private var mobileCompactGridView: some View {
        let allFields = viewModel.orderedFields
        let frozenField = allFields.first
        let scrollingFields = Array(allFields.dropFirst())
        let headerHeight: CGFloat = 38
        let rowHeight: CGFloat = ToneTokens.TouchTargets.iosMinPt

        return ToneCard(padding: 0) {
            HStack(alignment: .top, spacing: 0) {
                if let firstField = frozenField {
                    let firstWidth = columnWidth(for: firstField)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(firstField.name)
                            .toneFont(.xs, weight: .semibold)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            .lineLimit(1)
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .frame(width: firstWidth, height: headerHeight, alignment: .leading)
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
                                        .frame(width: firstWidth, height: rowHeight, alignment: .leading)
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
                                        .frame(width: columnWidth(for: field), height: headerHeight, alignment: .leading)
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
                                                    .frame(width: columnWidth(for: field), height: rowHeight, alignment: .leading)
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

