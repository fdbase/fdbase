import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// Pure Tone UI v1.3 Multi-Dimensional Tables explorer supporting all 7 Feishu Bitable views
/// (Grid/Cards with Hierarchy, Kanban, Calendar, Gallery, Gantt, Form, BI Dashboard), all 31 strong field types,
/// view protection badges, and record/field management.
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
                    message: "连接工作区后可按表格、看板、甘特图、表单与仪表盘浏览并录入业务记录。"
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
    @Environment(\.openURL) private var openURL

    @Bindable var viewModel: TablesViewModel
    let initialSpaceSlug: String?
    let initialTableID: String?
    let onNavigateBack: (() -> Void)?

    private var standaloneEditPresented: Binding<Bool> {
        Binding(
            get: { viewModel.isEditSheetPresented && viewModel.selectedRecord == nil },
            set: { if !$0 { viewModel.dismissEditSheet() } }
        )
    }

    private var standaloneDeleteAlertPresented: Binding<Bool> {
        Binding(
            get: { viewModel.recordPendingDeletion != nil && viewModel.selectedRecord == nil },
            set: { if !$0 { viewModel.cancelDeleteRecord() } }
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            ToneHeaderBar(
                title: viewModel.pane == .detail ? (viewModel.activeSchema?.table.name ?? "多维表") : "多维表",
                subtitle: viewModel.pane == .detail ? "共 \(viewModel.totalRecords) 条记录" : nil,
                leading: {
                    ToneIconButton(systemImage: "chevron.left", accessibilityLabel: "返回") {
                        if !viewModel.navigateUp() { onNavigateBack?() }
                    }
                    .accessibilityIdentifier("tables_back_btn")
                },
                trailing: {
                    HStack(spacing: ToneTokens.Spacing.space1) {
                        if viewModel.pane == .detail {
                            ToneIconButton(systemImage: "plus.rectangle.on.folder", accessibilityLabel: "新增字段") {
                                viewModel.isAddFieldSheetPresented = true
                            }
                            .accessibilityIdentifier("tables_add_field_btn")

                            ToneIconButton(systemImage: "plus", accessibilityLabel: "新建记录") {
                                viewModel.presentCreateSheet()
                            }
                            .accessibilityIdentifier("tables_create_btn")
                        }
                        ToneIconButton(systemImage: "arrow.clockwise", accessibilityLabel: "刷新", isDisabled: viewModel.isLoading) {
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
                    if let feedback = viewModel.actionFeedbackMessage {
                        ToneInlineBanner(title: feedback, tone: .success)
                    }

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
            await viewModel.handleNavigationTarget(spaceSlug: initialSpaceSlug, tableID: initialTableID)
        }
        .onChange(of: viewModel.pendingOpenURL) { _, newURL in
            if let url = newURL {
                openURL(url)
                viewModel.pendingOpenURL = nil
            }
        }
        .sheet(item: $viewModel.selectedRecord) { record in
            TableRecordDetailSheet(viewModel: viewModel, record: record)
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
        .sheet(isPresented: $viewModel.isAddFieldSheetPresented) {
            TableAddFieldSheet(viewModel: viewModel)
                .presentationDetents([.large])
        }
        .alert("确认删除记录", isPresented: standaloneDeleteAlertPresented) {
            Button("取消", role: .cancel) { viewModel.cancelDeleteRecord() }
            Button("删除", role: .destructive) { Task { await viewModel.confirmDeleteRecord() } }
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
                        ToneChip(space.name.isEmpty ? space.slug : space.name, isSelected: viewModel.isSpaceSelected(space)) {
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
                ToneEmptyState(systemImage: "tablecells", title: "暂无多维表", message: "当前空间还没有创建业务数据表。")
            }
        } else {
            ToneCard(padding: 0) {
                LazyVStack(spacing: 0) {
                    ForEach(Array(viewModel.tables.enumerated()), id: \.element.id) { index, table in
                        if index > 0 {
                            ToneDivider(subtle: true).padding(.leading, ToneTokens.Spacing.space4)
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
        let active = viewModel.activeView

        // Multi-view switcher bar with view protection indicators (locked / personal)
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(viewModel.views) { view in
                    let isSelected = view.id == active.id
                    let icon = view.isLocked ? "lock.fill" : view.viewKind.systemImage
                    let suffix = view.isPersonal ? "（个人）" : ""
                    ToneChip("\(view.name)\(suffix)", systemImage: icon, isSelected: isSelected) {
                        viewModel.selectView(view)
                    }
                }
            }
        }

        if active.isLocked || active.isPersonal || active.isHierarchyEnabled {
            HStack(spacing: ToneTokens.Spacing.space2) {
                if active.isLocked { ToneBadge("已锁定", tone: .warning) }
                if active.isPersonal { ToneBadge("个人视图", tone: .info) }
                if active.isHierarchyEnabled { ToneBadge("层级模式", tone: .neutral) }
            }
        }

        switch active.viewKind {
        case .form:
            TablesFormView(viewModel: viewModel, viewSpec: active)
        case .dashboard:
            TablesDashboardView(viewModel: viewModel, viewSpec: active)
        default:
            recordDrivenViewContent(activeView: active)
        }
    }

    @ViewBuilder
    private func recordDrivenViewContent(activeView: TableViewSpec) -> some View {
        if activeView.viewKind == .grid {
            HStack(spacing: ToneTokens.Spacing.space2) {
                ToneSegmentedControl(options: TablesDisplayMode.allCases, selection: $viewModel.displayMode) { $0.title }
                    .accessibilityIdentifier("tables_mode_picker")
                Spacer()
            }
        }

        HStack(spacing: ToneTokens.Spacing.space2) {
            ToneTextField(placeholder: "筛选当前表记录", text: $viewModel.searchQuery, accessibilityIdentifier: "tables_search_input")
                .onSubmit { Task { await viewModel.refreshRecords() } }
            ToneButton("筛选", variant: .secondary, accessibilityIdentifier: "tables_filter_btn") {
                Task { await viewModel.refreshRecords() }
            }
        }

        if !viewModel.visibleFields.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(viewModel.visibleFields) { field in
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
                ToneEmptyState(systemImage: "tray", title: "暂无匹配记录", message: "点击右上角新增一条记录，或调整筛选条件。", actionTitle: "新建记录") {
                    viewModel.presentCreateSheet()
                }
            }
        } else {
            switch activeView.viewKind {
            case .grid:
                if viewModel.displayMode == .cards {
                    mobileCardsView(hierarchy: activeView.isHierarchyEnabled)
                } else {
                    mobileCompactGridView(hierarchy: activeView.isHierarchyEnabled)
                }
            case .kanban:
                TablesKanbanView(viewModel: viewModel, viewSpec: activeView)
            case .calendar:
                TablesCalendarView(viewModel: viewModel, viewSpec: activeView)
            case .gallery:
                TablesGalleryView(viewModel: viewModel, viewSpec: activeView)
            case .gantt:
                TablesGanttView(viewModel: viewModel, viewSpec: activeView)
            case .form, .dashboard:
                EmptyView()
            }

            if viewModel.hasMoreRecords {
                ToneButton("加载更多", variant: .secondary, isLoading: viewModel.isLoadingMore, fullWidth: true, accessibilityIdentifier: "tables_load_more_btn") {
                    Task { await viewModel.loadMoreRecords() }
                }
            }
        }
    }

    private func mobileCardsView(hierarchy: Bool) -> some View {
        let nodes = hierarchy
            ? viewModel.hierarchyNodes
            : viewModel.records.map { TableHierarchyNode(record: $0, depth: 0, hasChildren: false, childCount: 0, isExpanded: true) }

        return LazyVStack(spacing: ToneTokens.Spacing.space3) {
            ForEach(nodes) { node in
                let record = node.record
                HStack(alignment: .top, spacing: ToneTokens.Spacing.space1) {
                    if hierarchy && node.depth > 0 {
                        Spacer().frame(width: CGFloat(node.depth) * 16)
                    }
                    ToneCard {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                            HStack(spacing: ToneTokens.Spacing.space2) {
                                if hierarchy && node.hasChildren {
                                    Button {
                                        viewModel.toggleHierarchyExpansion(record.id)
                                    } label: {
                                        Image(systemName: node.isExpanded ? "chevron.down" : "chevron.right")
                                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .semibold))
                                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                                            .frame(width: ToneTokens.TouchTargets.iosMinPt, height: ToneTokens.TouchTargets.iosMinPt)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(node.isExpanded ? "收起子记录" : "展开子记录")
                                }
                                Button {
                                    viewModel.selectedRecord = record
                                } label: {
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
                                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }

                            ForEach(Array(viewModel.visibleFields.prefix(4))) { field in
                                HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                                    Text(field.name)
                                        .toneFont(.xs, weight: .medium)
                                        .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                        .frame(width: 82, alignment: .leading)
                                        .lineLimit(1)
                                    TablesFieldCellView(
                                        record: record,
                                        field: field,
                                        compact: true,
                                        isBusy: viewModel.isCellBusy(recordID: record.id, fieldKey: field.fieldKey),
                                        onTriggerButton: field.strongFieldType == .button ? {
                                            Task<Void, Never> { await viewModel.triggerButton(record: record, field: field) }
                                        } : nil
                                    )
                                    Spacer(minLength: 0)
                                }
                            }
                        }
                    }
                    .contextMenu {
                        Button { viewModel.presentEditSheet(for: record) } label: { Label("编辑记录", systemImage: "pencil") }
                        if hierarchy {
                            Button { viewModel.presentCreateSheet(parentRecordID: record.id) } label: { Label("添加子记录", systemImage: "plus.square.on.square") }
                            if record.parentRecordID != nil {
                                Button { Task { await viewModel.unnestRecord(record) } } label: { Label("移至顶层", systemImage: "arrow.up.left") }
                            }
                        }
                        Button(role: .destructive) { viewModel.requestDeleteRecord(record) } label: { Label("删除记录", systemImage: "trash") }
                    }
                    .accessibilityIdentifier("table_card_\(record.id)")
                }
            }
        }
    }

    private func columnWidth(for field: TableField) -> CGFloat {
        let overrideWidth = viewModel.activeView.fieldWidths?[field.fieldKey]
        let raw = CGFloat(overrideWidth ?? field.widthPx)
        guard raw > 0 else { return 136 }
        return min(max(raw, 120), 220)
    }

    private func mobileCompactGridView(hierarchy: Bool) -> some View {
        let allFields = viewModel.visibleFields
        let frozenField = allFields.first
        let scrollingFields = Array(allFields.dropFirst())
        let nodes = hierarchy
            ? viewModel.hierarchyNodes
            : viewModel.records.map { TableHierarchyNode(record: $0, depth: 0, hasChildren: false, childCount: 0, isExpanded: true) }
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
                            ForEach(Array(nodes.enumerated()), id: \.element.id) { index, node in
                                if index > 0 { ToneDivider(subtle: true) }
                                HStack(spacing: ToneTokens.Spacing.space1) {
                                    if hierarchy && node.depth > 0 {
                                        Spacer().frame(width: CGFloat(node.depth) * 12)
                                    }
                                    if hierarchy && node.hasChildren {
                                        Button {
                                            viewModel.toggleHierarchyExpansion(node.record.id)
                                        } label: {
                                            Image(systemName: node.isExpanded ? "chevron.down" : "chevron.right")
                                                .font(.system(size: 12, weight: .semibold))
                                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel(node.isExpanded ? "收起子记录" : "展开子记录")
                                    }
                                    Button {
                                        viewModel.selectedRecord = node.record
                                    } label: {
                                        Text(node.record.formattedValue(for: firstField))
                                            .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                            .lineLimit(1)
                                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, ToneTokens.Spacing.space3)
                                .frame(width: firstWidth, height: rowHeight, alignment: .leading)
                            }
                        }
                    }

                    if !scrollingFields.isEmpty {
                        Rectangle().fill(theme.colors.border.color(for: colorScheme)).frame(width: 0.5)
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
                                ForEach(Array(nodes.enumerated()), id: \.element.id) { index, node in
                                    if index > 0 { ToneDivider(subtle: true) }
                                    Button {
                                        viewModel.selectedRecord = node.record
                                    } label: {
                                        HStack(spacing: 0) {
                                            ForEach(scrollingFields) { field in
                                                TablesFieldCellView(
                                                    record: node.record,
                                                    field: field,
                                                    compact: true,
                                                    isBusy: viewModel.isCellBusy(recordID: node.record.id, fieldKey: field.fieldKey)
                                                )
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
