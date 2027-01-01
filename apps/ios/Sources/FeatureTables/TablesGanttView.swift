import FDBCore
import SwiftUI
import ToneUI

/// Scrollable Gantt timeline view supporting `date_range` or `(date_field, end_date_field)` bars and milestones.
struct TablesGanttView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let viewSpec: TableViewSpec

    private struct GanttItem: Identifiable {
        let id: String
        let record: TableRecord
        let title: String
        let start: Date
        let end: Date
        let isMilestone: Bool
    }

    private let dayWidth: CGFloat = 28
    private let labelColumnWidth: CGFloat = 116
    private let rowHeight: CGFloat = 46

    private var dateFieldsPair: (startKey: String?, endKey: String?, isRange: Bool) {
        let fields = viewModel.orderedFields
        if let explicitStart = ResilientDecode.nonBlank(viewSpec.dateField),
           let field = fields.first(where: { $0.fieldKey == explicitStart }) {
            let isRange = field.strongFieldType == .dateRange
            return (explicitStart, ResilientDecode.nonBlank(viewSpec.endDateField), isRange)
        }
        if let rangeField = fields.first(where: { $0.strongFieldType == .dateRange }) {
            return (rangeField.fieldKey, nil, true)
        }
        let dateFields = fields.filter { $0.strongFieldType == .date }
        return (dateFields.first?.fieldKey, dateFields.dropFirst().first?.fieldKey, false)
    }

    private var items: [GanttItem] {
        let pair = dateFieldsPair
        guard let startKey = pair.startKey else { return [] }
        return viewModel.records.compactMap { record in
            let start: Date?
            let end: Date?
            if pair.isRange, case let .object(dict) = record.value(for: startKey) {
                start = TablesViewModel.parseDraftDate(dict["start"]?.stringValue)
                end = TablesViewModel.parseDraftDate(dict["end"]?.stringValue) ?? start
            } else {
                start = TablesViewModel.parseDraftDate(record.value(for: startKey)?.stringValue)
                if let endKey = pair.endKey {
                    end = TablesViewModel.parseDraftDate(record.value(for: endKey)?.stringValue) ?? start
                } else {
                    end = start
                }
            }
            guard let resolvedStart = start, let resolvedEnd = end else { return nil }
            let orderedEnd = max(resolvedStart, resolvedEnd)
            let days = Calendar.current.dateComponents([.day], from: resolvedStart, to: orderedEnd).day ?? 0
            return GanttItem(
                id: record.id,
                record: record,
                title: viewModel.primaryDisplayTitle(for: record),
                start: resolvedStart,
                end: orderedEnd,
                isMilestone: days == 0
            )
        }
    }

    private var timelineRange: (origin: Date, totalDays: Int) {
        let cal = Calendar.current
        let today = cal.startOfDay(for: Date())
        guard let minDate = items.map(\.start).min(),
              let maxDate = items.map(\.end).max() else {
            return (today, 14)
        }
        let startDay = cal.date(byAdding: .day, value: -2, to: cal.startOfDay(for: minDate)) ?? cal.startOfDay(for: minDate)
        let endDay = cal.date(byAdding: .day, value: 4, to: cal.startOfDay(for: maxDate)) ?? cal.startOfDay(for: maxDate)
        let span = max(14, (cal.dateComponents([.day], from: startDay, to: endDay).day ?? 14) + 1)
        return (startDay, min(span, 180))
    }

    private static let shortDayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MM/dd"
        return f
    }()

    var body: some View {
        let renderedItems = items
        if renderedItems.isEmpty {
            ToneCard {
                ToneEmptyState(
                    systemImage: "chart.bar.xaxis",
                    title: "暂无排期数据",
                    message: "请为表配置日期或日期区间字段，并在记录中填写起止日期后查看甘特图。"
                )
            }
        } else {
            let range = timelineRange
            let timelineWidth = CGFloat(range.totalDays) * dayWidth
            ToneCard(padding: 0) {
                HStack(alignment: .top, spacing: 0) {
                    // Frozen task title column
                    VStack(alignment: .leading, spacing: 0) {
                        Text("任务")
                            .toneFont(.xs, weight: .semibold)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            .padding(.horizontal, ToneTokens.Spacing.space3)
                            .frame(width: labelColumnWidth, height: 36, alignment: .leading)
                            .background(theme.colors.bgSubtle.color(for: colorScheme))
                        ToneDivider()
                        ForEach(Array(renderedItems.enumerated()), id: \.element.id) { idx, item in
                            if idx > 0 { ToneDivider(subtle: true) }
                            Button {
                                viewModel.selectedRecord = item.record
                            } label: {
                                Text(item.title)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                                    .padding(.horizontal, ToneTokens.Spacing.space3)
                                    .frame(width: labelColumnWidth, height: rowHeight, alignment: .leading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    Rectangle()
                        .fill(theme.colors.border.color(for: colorScheme))
                        .frame(width: 0.5)

                    // Scrollable timeline bars
                    ScrollView(.horizontal, showsIndicators: true) {
                        VStack(alignment: .leading, spacing: 0) {
                            timelineHeader(origin: range.origin, totalDays: range.totalDays)
                            ToneDivider()
                            ZStack(alignment: .topLeading) {
                                todayMarker(origin: range.origin, totalDays: range.totalDays, height: CGFloat(renderedItems.count) * rowHeight)
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(Array(renderedItems.enumerated()), id: \.element.id) { idx, item in
                                        if idx > 0 { ToneDivider(subtle: true) }
                                        timelineRow(item: item, origin: range.origin, totalWidth: timelineWidth)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func timelineHeader(origin: Date, totalDays: Int) -> some View {
        let cal = Calendar.current
        return HStack(spacing: 0) {
            ForEach(0..<totalDays, id: \.self) { offset in
                let day = cal.date(byAdding: .day, value: offset, to: origin) ?? origin
                let showLabel = offset % 3 == 0
                Text(showLabel ? Self.shortDayFormatter.string(from: day) : "")
                    .toneFont(.xs, weight: .medium, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    .frame(width: dayWidth, height: 36, alignment: .leading)
            }
        }
        .background(theme.colors.bgSubtle.color(for: colorScheme))
    }

    @ViewBuilder
    private func todayMarker(origin: Date, totalDays: Int, height: CGFloat) -> some View {
        let cal = Calendar.current
        let diff = cal.dateComponents([.day], from: origin, to: cal.startOfDay(for: Date())).day ?? -1
        if diff >= 0 && diff < totalDays {
            Rectangle()
                .fill(theme.colors.danger.color(for: colorScheme).opacity(0.6))
                .frame(width: 1.5, height: max(height, rowHeight))
                .offset(x: CGFloat(diff) * dayWidth + dayWidth / 2)
        }
    }

    private func timelineRow(item: GanttItem, origin: Date, totalWidth: CGFloat) -> some View {
        let cal = Calendar.current
        let startOffset = max(0, cal.dateComponents([.day], from: origin, to: cal.startOfDay(for: item.start)).day ?? 0)
        let durationDays = max(1, (cal.dateComponents([.day], from: cal.startOfDay(for: item.start), to: cal.startOfDay(for: item.end)).day ?? 0) + 1)
        let xPos = CGFloat(startOffset) * dayWidth

        return ZStack(alignment: .leading) {
            Color.clear.frame(width: totalWidth, height: rowHeight)
            Button {
                viewModel.selectedRecord = item.record
            } label: {
                if item.isMilestone {
                    HStack(spacing: ToneTokens.Spacing.space1_5) {
                        Image(systemName: "diamond.fill")
                            .font(.system(size: ToneTokens.TouchTargets.iconSm, weight: .semibold))
                            .foregroundStyle(theme.colors.warning.color(for: colorScheme))
                        Text(item.title)
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                            .lineLimit(1)
                    }
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                } else {
                    let barWidth = max(dayWidth, CGFloat(durationDays) * dayWidth - 4)
                    HStack(spacing: ToneTokens.Spacing.space1) {
                        Text(item.title)
                            .toneFont(.xs, weight: .medium)
                            .foregroundStyle(theme.colors.inkOnPrimary.color(for: colorScheme))
                            .lineLimit(1)
                            .padding(.horizontal, ToneTokens.Spacing.space2)
                    }
                    .frame(width: barWidth, height: 28, alignment: .leading)
                    .background(theme.colors.primary.color(for: colorScheme))
                    .toneClipped(.sm)
                    .frame(minHeight: ToneTokens.TouchTargets.iosMinPt)
                }
            }
            .buttonStyle(.plain)
            .offset(x: xPos)
        }
    }
}
