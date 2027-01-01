import FDBCore
import SwiftUI
import ToneUI

/// Kanban board view grouping records by `groupByField` (or first select/stage field).
struct TablesKanbanView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let viewSpec: TableViewSpec

    private var groupField: TableField? {
        if let explicit = ResilientDecode.nonBlank(viewSpec.groupByField),
           let field = viewModel.orderedFields.first(where: { $0.fieldKey == explicit }) {
            return field
        }
        return viewModel.orderedFields.first(where: { $0.strongFieldType == .select || $0.strongFieldType == .stage })
    }

    private var lanes: [(title: String, records: [TableRecord])] {
        guard let field = groupField else { return [("全部记录", viewModel.records)] }
        var buckets: [String: [TableRecord]] = [:]
        for record in viewModel.records {
            let label = record.formattedValue(for: field)
            let key = label == "—" ? "未分类" : label
            buckets[key, default: []].append(record)
        }
        var orderedKeys = field.selectChoices
        for key in buckets.keys.sorted() where !orderedKeys.contains(key) {
            orderedKeys.append(key)
        }
        return orderedKeys.compactMap { key in
            guard let items = buckets[key], !items.isEmpty || field.selectChoices.contains(key) else { return nil }
            return (key, items)
        }
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: ToneTokens.Spacing.space3) {
                ForEach(lanes, id: \.title) { lane in
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                        HStack {
                            Text(lane.title)
                                .toneFont(.sm, weight: .semibold)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            Spacer()
                            ToneBadge("\(lane.records.count)", tone: .neutral)
                        }
                        ForEach(lane.records) { record in
                            Button {
                                viewModel.selectedRecord = record
                            } label: {
                                ToneCard {
                                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                                        Text(viewModel.primaryDisplayTitle(for: record))
                                            .toneFont(.sm, weight: .semibold)
                                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                            .lineLimit(2)
                                        ForEach(Array(viewModel.visibleFields.prefix(3))) { field in
                                            TablesFieldCellView(
                                                record: record,
                                                field: field,
                                                compact: true,
                                                isBusy: viewModel.isCellBusy(recordID: record.id, fieldKey: field.fieldKey)
                                            )
                                        }
                                    }
                                }
                            }
                            .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                        }
                    }
                    .frame(width: 248, alignment: .topLeading)
                }
            }
        }
    }
}

/// Agenda/Calendar view grouping records chronologically by `dateField` or first date/date_range field.
struct TablesCalendarView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let viewSpec: TableViewSpec

    private var dateField: TableField? {
        if let explicit = ResilientDecode.nonBlank(viewSpec.dateField),
           let field = viewModel.orderedFields.first(where: { $0.fieldKey == explicit }) {
            return field
        }
        return viewModel.orderedFields.first(where: { $0.strongFieldType == .date || $0.strongFieldType == .dateRange })
    }

    private var groupedByDate: [(day: String, records: [TableRecord])] {
        guard let field = dateField else { return [] }
        var map: [String: [TableRecord]] = [:]
        for record in viewModel.records {
            let raw: String?
            if field.strongFieldType == .dateRange, case let .object(dict) = record.value(for: field.fieldKey) {
                raw = dict["start"]?.stringValue
            } else {
                raw = record.value(for: field.fieldKey)?.stringValue
            }
            let dayKey = ResilientDecode.nonBlank(raw).map { String($0.prefix(10)) } ?? "未排期"
            map[dayKey, default: []].append(record)
        }
        return map.keys.sorted().map { ($0, map[$0] ?? []) }
    }

    var body: some View {
        let groups = groupedByDate
        if groups.isEmpty {
            ToneCard {
                ToneEmptyState(systemImage: "calendar", title: "暂无日历事件", message: "请先在表中配置日期或日期区间字段。")
            }
        } else {
            LazyVStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                ForEach(groups, id: \.day) { group in
                    VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                        Text(group.day)
                            .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        ForEach(group.records) { record in
                            Button {
                                viewModel.selectedRecord = record
                            } label: {
                                ToneCard {
                                    HStack(spacing: ToneTokens.Spacing.space2) {
                                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                                            Text(viewModel.primaryDisplayTitle(for: record))
                                                .toneFont(.base, weight: .medium)
                                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                            if let field = dateField {
                                                Text(record.formattedValue(for: field))
                                                    .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                                            }
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .medium))
                                            .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
                                    }
                                }
                            }
                            .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
                        }
                    }
                }
            }
        }
    }
}

/// Visual 2-column Gallery view with cover image resolving from `coverField` or first image `attachment` URL.
struct TablesGalleryView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let viewSpec: TableViewSpec

    private let columns = [
        GridItem(.flexible(), spacing: ToneTokens.Spacing.space3),
        GridItem(.flexible(), spacing: ToneTokens.Spacing.space3),
    ]

    var body: some View {
        LazyVGrid(columns: columns, spacing: ToneTokens.Spacing.space3) {
            ForEach(viewModel.records) { record in
                let coverURL = record.firstImageAttachmentURL(
                    fields: viewModel.orderedFields,
                    coverFieldKey: viewSpec.coverField
                )
                Button {
                    viewModel.selectedRecord = record
                } label: {
                    ToneCard(padding: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            Group {
                                if let coverURL {
                                    AsyncImage(url: coverURL) { image in
                                        image.resizable().scaledToFill()
                                    } placeholder: {
                                        coverPlaceholder
                                    }
                                } else {
                                    coverPlaceholder
                                }
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 108)
                            .clipped()

                            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1_5) {
                                Text(viewModel.primaryDisplayTitle(for: record))
                                    .toneFont(.sm, weight: .semibold)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                                ForEach(Array(viewModel.visibleFields.dropFirst().prefix(2))) { field in
                                    TablesFieldCellView(
                                        record: record,
                                        field: field,
                                        compact: true,
                                        isBusy: viewModel.isCellBusy(recordID: record.id, fieldKey: field.fieldKey)
                                    )
                                }
                            }
                            .padding(ToneTokens.Spacing.space3)
                        }
                    }
                }
                .buttonStyle(TonePressButtonStyle(pressedScale: ToneMotion.pressScaleCard))
            }
        }
    }

    private var coverPlaceholder: some View {
        ZStack {
            theme.colors.bgSubtle.color(for: colorScheme)
            Image(systemName: "photo")
                .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .regular))
                .foregroundStyle(theme.colors.inkFaint.color(for: colorScheme))
        }
    }
}
