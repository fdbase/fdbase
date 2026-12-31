import FDBCore
import SwiftUI
import ToneUI

// MARK: - 5. MetricStrip (`.monospacedDigit()` KPI grid)

struct ToneMetricStripBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.toneIROntologyRuntime) private var ontologyRuntime

    let block: ToneIRBlock

    var body: some View {
        let entries = resolvedMetrics()
        let columns = entries.count <= 1
            ? [GridItem(.flexible())]
            : [
                GridItem(.flexible(), spacing: ToneTokens.Spacing.space3),
                GridItem(.flexible(), spacing: ToneTokens.Spacing.space3),
            ]

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            if let title = block.title, !title.isEmpty {
                Text(title)
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

            if entries.isEmpty {
                ToneEmptyState(systemImage: "chart.line.uptrend.xyaxis", title: "暂无指标数据")
            } else {
                LazyVGrid(columns: columns, spacing: ToneTokens.Spacing.space3) {
                    ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                        ToneIRBlockSurface(padding: ToneTokens.Spacing.space4, radius: ToneTokens.Radii.md) {
                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                                Text(entry.label)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                    .lineLimit(1)

                                Text(entry.value)
                                    .toneFont(.xlPlus, weight: .semibold, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.8)

                                if let delta = entry.delta, !delta.isEmpty {
                                    ToneBadge(delta, tone: deltaTone(for: delta))
                                }
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
    }

    private struct MetricEntry {
        let label: String
        let value: String
        let delta: String?
    }

    private func resolvedMetrics() -> [MetricEntry] {
        if !block.items.isEmpty {
            return block.items.map { item in
                MetricEntry(
                    label: item["label"]?.displayString ?? "指标",
                    value: item["value"]?.displayString ?? "—",
                    delta: item["delta"]?.displayString
                )
            }
        }
        if let runtimeMetrics = ontologyRuntime?.metrics(for: block), !runtimeMetrics.isEmpty {
            return runtimeMetrics.map { resolved in
                MetricEntry(label: resolved.label, value: resolved.value, delta: resolved.delta)
            }
        }
        if let metrics = block.binding?.metrics, !metrics.isEmpty {
            let placeholder = (ontologyRuntime?.isLoading == true) ? "…" : "—"
            return metrics.map { spec in
                MetricEntry(label: spec.label, value: placeholder, delta: nil)
            }
        }
        return []
    }

    private func deltaTone(for delta: String) -> ToneSemanticTone {
        if delta.hasPrefix("+") { return .success }
        if delta.hasPrefix("-") { return .danger }
        return .neutral
    }
}

// MARK: - 6. ChartBlock

struct ToneChartBlockView: View {
    let block: ToneIRBlock

    var body: some View {
        ToneIRBlockSurface {
            if let chart = block.chart {
                ToneChartView(spec: chart, title: block.title)
            } else {
                ToneEmptyState(systemImage: "chart.bar", title: "暂无可展示的图表数据")
            }
        }
    }
}

// MARK: - 7. DataGridBlock (virtualized compact cards + sticky-first-column sortable table)

/// Pure numeric-aware sort helper for `DataGridBlock` rows (directly unit-testable).
public enum ToneDataGridSortEngine: Sendable {
    public static func sortRows(
        _ rows: [[AnyJSONValue]],
        byColumn columnIndex: Int,
        ascending: Bool
    ) -> [[AnyJSONValue]] {
        guard columnIndex >= 0 else { return rows }
        return rows.enumerated().sorted { lhs, rhs in
            let aVal = columnIndex < lhs.element.count ? lhs.element[columnIndex] : .null
            let bVal = columnIndex < rhs.element.count ? rhs.element[columnIndex] : .null
            let cmp = compareValues(aVal, bVal)
            if cmp == 0 {
                return lhs.offset < rhs.offset
            }
            return ascending ? (cmp < 0) : (cmp > 0)
        }.map(\.element)
    }

    private static func compareValues(_ lhs: AnyJSONValue, _ rhs: AnyJSONValue) -> Int {
        if let aNum = numericValue(of: lhs), let bNum = numericValue(of: rhs) {
            if aNum == bNum { return 0 }
            return aNum < bNum ? -1 : 1
        }
        let aStr = lhs.displayString
        let bStr = rhs.displayString
        let res = aStr.localizedStandardCompare(bStr)
        switch res {
        case .orderedAscending:
            return -1
        case .orderedDescending:
            return 1
        case .orderedSame:
            return 0
        }
    }

    private static func numericValue(of val: AnyJSONValue) -> Double? {
        switch val {
        case let .int(i):
            return Double(i)
        case let .double(d):
            return d
        case let .string(raw):
            let cleaned = raw
                .replacingOccurrences(of: ",", with: "")
                .replacingOccurrences(of: "$", with: "")
                .replacingOccurrences(of: "¥", with: "")
                .replacingOccurrences(of: "%", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return Double(cleaned)
        default:
            return nil
        }
    }
}

struct ToneDataGridBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.toneIROntologyRuntime) private var ontologyRuntime

    private enum DisplayMode: String, Hashable, Sendable {
        case cards = "卡片"
        case table = "表格"
    }

    let block: ToneIRBlock

    @State private var displayMode: DisplayMode = .cards
    @State private var searchQuery: String = ""
    @State private var sortColumnIndex: Int?
    @State private var sortAscending: Bool = true

    var body: some View {
        let filteredRows = computeFilteredAndSortedRows()

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            HStack(alignment: .center, spacing: ToneTokens.Spacing.space2) {
                if let title = block.title, !title.isEmpty {
                    Text(title)
                        .toneFont(.base, weight: .semibold)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }
                Spacer(minLength: ToneTokens.Spacing.space2)
                ToneSegmentedControl(
                    options: [DisplayMode.cards, DisplayMode.table],
                    selection: $displayMode
                ) { $0.rawValue }
            }

            if effectiveRows.count > 2 {
                ToneTextField(
                    placeholder: "搜索记录",
                    text: $searchQuery
                )
            }

            if filteredRows.isEmpty {
                ToneEmptyState(systemImage: "tablecells", title: "暂无匹配的数据记录")
            } else if displayMode == .cards {
                LazyVStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(Array(filteredRows.enumerated()), id: \.offset) { _, row in
                        compactRecordCard(row: row)
                    }
                }
            } else {
                horizontalTable(rows: filteredRows)
            }
        }
    }

    private func compactRecordCard(row: [AnyJSONValue]) -> some View {
        let totalCells = max(block.columns.count, row.count)
        let usesTrailingStatusBadge: Bool = {
            guard block.columns.count >= 3,
                  let lastCol = block.columns.last else {
                return false
            }
            let lowerKey = lastCol.fieldKey.lowercased()
            let lowerLabel = lastCol.label.lowercased()
            return lowerKey.contains("status")
                || lowerKey.contains("state")
                || lowerLabel.contains("状态")
        }()
        let detailEndIndex = usesTrailingStatusBadge ? max(1, totalCells - 1) : totalCells

        return ToneIRBlockSurface(padding: ToneTokens.Spacing.space4, radius: ToneTokens.Radii.md) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                if let first = row.first {
                    HStack(alignment: .firstTextBaseline, spacing: ToneTokens.Spacing.space2) {
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space0_5) {
                            if let firstCol = block.columns.first, !firstCol.label.isEmpty {
                                Text(firstCol.label)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            }
                            Text(first.displayString)
                                .toneFont(.base, weight: .semibold, monospacedDigits: true)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        }
                        Spacer(minLength: ToneTokens.Spacing.space2)
                        if usesTrailingStatusBadge,
                           let lastCol = block.columns.last,
                           block.columns.count - 1 < row.count {
                            let badgeVal = row[block.columns.count - 1].displayString
                            ToneBadge(badgeVal, tone: .neutral)
                                .accessibilityLabel("\(lastCol.label)：\(badgeVal)")
                        }
                    }
                }

                if detailEndIndex > 1 {
                    ForEach(1..<detailEndIndex, id: \.self) { colIdx in
                        let colLabel = colIdx < block.columns.count
                            ? block.columns[colIdx].label
                            : "字段 \(colIdx + 1)"
                        let cellText = colIdx < row.count ? row[colIdx].displayString : "—"
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            Text(colLabel)
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            Spacer(minLength: ToneTokens.Spacing.space2)
                            Text(cellText)
                                .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        }
                    }
                }
            }
        }
    }

    private func horizontalTable(rows: [[AnyJSONValue]]) -> some View {
        let hasPinnedFirstColumn = block.columns.count >= 2
        let pinnedColumn = block.columns.first
        let scrollableColumns = hasPinnedFirstColumn
            ? Array(block.columns.enumerated().dropFirst())
            : Array(block.columns.enumerated())

        return ToneIRBlockSurface(padding: ToneTokens.Spacing.space3, radius: ToneTokens.Radii.md) {
            HStack(alignment: .top, spacing: 0) {
                if hasPinnedFirstColumn, let pinnedColumn {
                    VStack(alignment: .leading, spacing: 0) {
                        sortableColumnHeader(index: 0, label: pinnedColumn.label, width: 112)
                        ToneDivider()
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                                let text = row.first?.displayString ?? "—"
                                Text(text)
                                    .toneFont(.sm, weight: .medium, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .frame(width: 112, alignment: .leading)
                                    .frame(minHeight: 36)
                                    .lineLimit(1)
                                    .padding(.vertical, ToneTokens.Spacing.space1)

                                if rIdx < rows.count - 1 {
                                    ToneDivider(subtle: true)
                                }
                            }
                        }
                    }
                    .padding(.trailing, ToneTokens.Spacing.space2)

                    Rectangle()
                        .fill(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                        .frame(width: 0.5)
                        .padding(.trailing, ToneTokens.Spacing.space2)
                }

                ScrollView(.horizontal, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: ToneTokens.Spacing.space3) {
                            ForEach(scrollableColumns, id: \.offset) { colIdx, col in
                                sortableColumnHeader(index: colIdx, label: col.label, width: 116)
                            }
                        }
                        ToneDivider()

                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                                HStack(spacing: ToneTokens.Spacing.space3) {
                                    ForEach(scrollableColumns, id: \.offset) { cIdx, _ in
                                        let text = cIdx < row.count ? row[cIdx].displayString : "—"
                                        Text(text)
                                            .toneFont(.sm, weight: cIdx == 0 ? .medium : .regular, monospacedDigits: true)
                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                            .frame(width: 116, alignment: .leading)
                                            .frame(minHeight: 36)
                                            .lineLimit(1)
                                    }
                                }
                                .padding(.vertical, ToneTokens.Spacing.space1)

                                if rIdx < rows.count - 1 {
                                    ToneDivider(subtle: true)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func sortableColumnHeader(index: Int, label: String, width: CGFloat) -> some View {
        let isSorted = sortColumnIndex == index
        return Button {
            toggleSort(for: index)
        } label: {
            HStack(spacing: ToneTokens.Spacing.space1) {
                Text(label)
                    .toneFont(.xs, weight: .semibold)
                    .foregroundStyle(
                        isSorted
                            ? theme.colors.ink.color(for: colorScheme)
                            : theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast)
                    )
                    .lineLimit(1)
                if isSorted {
                    Image(systemName: sortAscending ? "arrow.up" : "arrow.down")
                        .font(.system(size: ToneTokens.TouchTargets.iconXs, weight: .semibold))
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }
            }
            .frame(width: width, alignment: .leading)
            .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(label)排序")
    }

    private func toggleSort(for colIdx: Int) {
        if sortColumnIndex == colIdx {
            if sortAscending {
                sortAscending = false
            } else {
                sortColumnIndex = nil
                sortAscending = true
            }
        } else {
            sortColumnIndex = colIdx
            sortAscending = true
        }
    }

    private var effectiveRows: [[AnyJSONValue]] {
        if !block.rows.isEmpty {
            return block.rows
        }
        return ontologyRuntime?.rows(for: block) ?? []
    }

    private func computeFilteredAndSortedRows() -> [[AnyJSONValue]] {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let sourceRows = effectiveRows
        let baseRows: [[AnyJSONValue]]
        if trimmed.isEmpty {
            baseRows = sourceRows
        } else {
            baseRows = sourceRows.filter { row in
                row.contains { $0.displayString.lowercased().contains(trimmed) }
            }
        }
        if let sortColumnIndex {
            return ToneDataGridSortEngine.sortRows(baseRows, byColumn: sortColumnIndex, ascending: sortAscending)
        }
        return baseRows
    }
}

// MARK: - 8. KanbanBlock (O(N) grouped lanes + iOS 18 two-way `.scrollPosition`)

struct ToneKanbanBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let block: ToneIRBlock

    @State private var scrolledLaneID: Int? = 0

    var body: some View {
        let activeLaneIndex = scrolledLaneID ?? 0
        let laneBuckets = groupedItemsByLaneIndex()

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            if let title = block.title, !title.isEmpty {
                Text(title)
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

            if block.columns.isEmpty {
                ToneEmptyState(systemImage: "rectangle.split.3x1", title: "暂无看板泳道")
            } else {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: ToneTokens.Spacing.space2) {
                            ForEach(Array(block.columns.enumerated()), id: \.offset) { idx, lane in
                                ToneChip(lane.label, isSelected: idx == activeLaneIndex) {
                                    ToneMotion.withToneAnimation(.snappy, reduceMotion: reduceMotion) {
                                        scrolledLaneID = idx
                                    }
                                }
                            }
                        }
                    }

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
                            ForEach(Array(block.columns.enumerated()), id: \.offset) { idx, lane in
                                let laneItems = laneBuckets[idx] ?? []
                                ToneIRBlockSurface(padding: ToneTokens.Spacing.space4, radius: ToneTokens.Radii.lg) {
                                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                                        HStack(spacing: ToneTokens.Spacing.space2) {
                                            Text(lane.label)
                                                .toneFont(.sm, weight: .semibold)
                                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                            Spacer()
                                            if !laneItems.isEmpty {
                                                ToneBadge("\(laneItems.count)", tone: .neutral)
                                            }
                                        }

                                        if laneItems.isEmpty {
                                            Text("当前泳道暂无条目")
                                                .toneFont(.xs, weight: .regular)
                                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                                .padding(.vertical, ToneTokens.Spacing.space2)
                                        } else {
                                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                                                ForEach(Array(laneItems.enumerated()), id: \.offset) { _, item in
                                                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                                        Text(item["title"]?.displayString ?? item["label"]?.displayString ?? "事项")
                                                            .toneFont(.sm, weight: .medium)
                                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                                        if let subtitle = item["subtitle"]?.displayString ?? item["value"]?.displayString,
                                                           !subtitle.isEmpty {
                                                            Text(subtitle)
                                                                .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                                        }
                                                    }
                                                    .padding(ToneTokens.Spacing.space3)
                                                    .frame(maxWidth: .infinity, alignment: .leading)
                                                    .background(theme.colors.bgSubtle.color(for: colorScheme))
                                                    .toneClipped(.md)
                                                    .toneBorder(
                                                        theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast),
                                                        radius: ToneTokens.Radii.md,
                                                        lineWidth: 0.5
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                                .frame(width: 280, alignment: .topLeading)
                                .id(idx)
                            }
                        }
                        .scrollTargetLayout()
                    }
                    .scrollTargetBehavior(.viewAligned)
                    .scrollPosition(id: $scrolledLaneID)
                }
            }
        }
    }

    private func groupedItemsByLaneIndex() -> [Int: [[String: AnyJSONValue]]] {
        var indexByKey: [String: Int] = [:]
        for (idx, lane) in block.columns.enumerated() {
            indexByKey[lane.fieldKey] = idx
            indexByKey[lane.label] = idx
        }
        var grouped: [Int: [[String: AnyJSONValue]]] = [:]
        for item in block.items {
            let laneRef = item["lane"]?.displayString
                ?? item["column"]?.displayString
                ?? item["status"]?.displayString
                ?? item["field_key"]?.displayString
            if let laneRef, let targetIdx = indexByKey[laneRef] {
                grouped[targetIdx, default: []].append(item)
            }
        }
        return grouped
    }
}

// MARK: - 9. FilterBarBlock (humanized field labels + multi-option Menu chips)

public enum ToneFilterBarHumanizer: Sendable {
    public static func humanizeFieldKey(_ rawKey: String) -> String {
        let stripped = rawKey.hasPrefix("fld_") ? String(rawKey.dropFirst(4)) : rawKey
        switch stripped.lowercased() {
        case "status", "state":
            return "状态"
        case "region", "area":
            return "区域"
        case "risk_tier", "risk_level", "risk":
            return "风险等级"
        case "owner", "assignee":
            return "负责人"
        case "date", "created_at", "updated_at":
            return "日期"
        case "category", "type", "kind":
            return "类别"
        case "priority":
            return "优先级"
        default:
            let words = stripped
                .split(separator: "_")
                .map { part in
                    part.prefix(1).uppercased() + part.dropFirst()
                }
            return words.isEmpty ? "筛选项" : words.joined(separator: " ")
        }
    }
}

struct ToneFilterBarBlockView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    let block: ToneIRBlock
    let callbacks: ToneIRCallbacks

    @State private var activeFilters: [String: String] = [:]

    var body: some View {
        let filters = resolvedFilters()

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            if let title = block.title, !title.isEmpty {
                Text(title)
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    ForEach(filters, id: \.key) { filter in
                        let selectedVal = activeFilters[filter.key]
                        let isSelected = selectedVal != nil

                        if filter.choices.isEmpty {
                            ToneChip(
                                filter.label,
                                systemImage: isSelected ? "checkmark" : "line.3.horizontal.decrease",
                                isSelected: isSelected
                            ) {
                                if isSelected {
                                    activeFilters.removeValue(forKey: filter.key)
                                } else {
                                    activeFilters[filter.key] = filter.label
                                }
                                callbacks.onFilterChange(block.id ?? "filter_bar", activeFilters)
                            }
                        } else {
                            Menu {
                                Button("全部") {
                                    activeFilters.removeValue(forKey: filter.key)
                                    callbacks.onFilterChange(block.id ?? "filter_bar", activeFilters)
                                }
                                ForEach(filter.choices, id: \.self) { choice in
                                    Button(choice) {
                                        activeFilters[filter.key] = choice
                                        callbacks.onFilterChange(block.id ?? "filter_bar", activeFilters)
                                    }
                                }
                            } label: {
                                ToneChipLabel(
                                    selectedVal.map { "\(filter.label)：\($0)" } ?? filter.label,
                                    systemImage: isSelected ? "checkmark" : "chevron.down",
                                    isSelected: isSelected
                                )
                            }
                            .accessibilityLabel(selectedVal.map { "\(filter.label)：\($0)" } ?? filter.label)
                        }
                    }
                }
            }
        }
    }

    private struct FilterOption {
        let key: String
        let label: String
        let choices: [String]
    }

    private func resolvedFilters() -> [FilterOption] {
        if !block.items.isEmpty {
            return block.items.enumerated().map { idx, item in
                let key = item["field_key"]?.displayString ?? "filter_\(idx)"
                let rawLabel = item["label"]?.displayString
                let cleanLabel = (rawLabel?.hasPrefix("fld_") == false ? rawLabel : nil)
                    ?? ToneFilterBarHumanizer.humanizeFieldKey(key)
                let choices = (item["options"]?.arrayValue ?? []).compactMap { val -> String? in
                    if let s = val.stringValue, !s.isEmpty { return s }
                    if let l = val.objectValue?["label"]?.stringValue, !l.isEmpty { return l }
                    return nil
                }
                return FilterOption(key: key, label: cleanLabel, choices: choices)
            }
        }
        return (block.binding?.filterFields ?? []).map { fk in
            FilterOption(key: fk, label: ToneFilterBarHumanizer.humanizeFieldKey(fk), choices: [])
        }
    }
}
