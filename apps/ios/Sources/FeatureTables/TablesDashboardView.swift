import Charts
import FDBCore
import SwiftUI
import ToneIR
import ToneUI

/// BI Dashboard View rendering persisted `dashboard_config` widgets backed by `POST /api/v1/tables/{id}/aggregate`.
struct TablesDashboardView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    @Bindable var viewModel: TablesViewModel
    let viewSpec: TableViewSpec

    @State private var responsesByWidgetID: [String: TableAggregateResponse] = [:]
    @State private var isLoadingWidgets: Bool = false

    private var widgets: [TableDashboardWidgetSpec] {
        let parsed = TableDashboardWidgetSpec.parseList(from: viewSpec)
        if !parsed.isEmpty { return parsed }
        var fallback: [TableDashboardWidgetSpec] = [
            TableDashboardWidgetSpec(id: "auto_kpi", kind: "kpi", title: "记录总数", metricOp: .count),
        ]
        if let selectField = viewModel.orderedFields.first(where: {
            $0.strongFieldType == .select || $0.strongFieldType == .stage
        }) {
            fallback.append(
                TableDashboardWidgetSpec(
                    id: "auto_bar",
                    kind: "bar",
                    title: "按「\(selectField.name)」分布",
                    groupByField: selectField.fieldKey,
                    metricOp: .count
                )
            )
        }
        return fallback
    }

    var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            if isLoadingWidgets && responsesByWidgetID.isEmpty {
                ToneCard {
                    HStack(spacing: ToneTokens.Spacing.space3) {
                        ToneSpinner(size: ToneTokens.TouchTargets.iconMd)
                        Text("正在汇总仪表盘指标…")
                            .toneFont(.sm, weight: .regular)
                            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                    }
                }
            } else {
                ForEach(widgets) { widget in
                    widgetCard(for: widget)
                }
            }
        }
        .task(id: "\(viewModel.activeSchema?.table.id ?? "")::\(viewSpec.id)::\(viewModel.records.count)") {
            await loadAllWidgets()
        }
    }

    @ViewBuilder
    private func widgetCard(for widget: TableDashboardWidgetSpec) -> some View {
        let response = responsesByWidgetID[widget.id]
        ToneCard {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                Text(widget.title)
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))

                switch widget.kind {
                case "kpi", "number", "metric":
                    kpiBody(widget: widget, response: response)
                case "bar", "column":
                    ToneChartView(spec: ToneIRChartSpec(chartType: ToneIRChartType.bar.rawValue, data: chartPoints(from: response)))
                case "horizontal_bar", "hbar":
                    horizontalBarBody(points: chartPoints(from: response))
                case "line", "area", "line_area":
                    ToneChartView(spec: ToneIRChartSpec(chartType: ToneIRChartType.lineArea.rawValue, data: chartPoints(from: response)))
                case "pie", "donut":
                    ToneChartView(spec: ToneIRChartSpec(chartType: ToneIRChartType.donut.rawValue, data: chartPoints(from: response)))
                case "funnel":
                    ToneChartView(spec: ToneIRChartSpec(chartType: ToneIRChartType.funnel.rawValue, data: chartPoints(from: response)))
                case "combo":
                    ToneChartView(spec: ToneIRChartSpec(chartType: ToneIRChartType.combo.rawValue, data: chartPoints(from: response)))
                case "scatter":
                    scatterBody(points: response?.scatterPoints ?? [])
                case "wordcloud", "word_cloud":
                    wordCloudBody(words: response?.wordFrequencies ?? [])
                case "progress", "progress_goal", "gauge":
                    progressGoalBody(widget: widget, response: response)
                case "text", "text_note", "note":
                    Text(widget.content ?? "暂无说明内容")
                        .toneFont(.sm, weight: .regular)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                case "embedded_view", "view":
                    embeddedViewBody(widget: widget)
                default:
                    ToneChartView(spec: ToneIRChartSpec(chartType: ToneIRChartType.bar.rawValue, data: chartPoints(from: response)))
                }
            }
        }
    }

    private func kpiBody(widget: TableDashboardWidgetSpec, response: TableAggregateResponse?) -> some View {
        let val = primaryMetricValue(from: response) ?? Double(viewModel.totalRecords)
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
            Text(formatMetricNumber(val))
                .toneFont(.display2xl, weight: .semibold, monospacedDigits: true)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            if let field = widget.metricField {
                Text("\(widget.metricOp.rawValue.uppercased()) · \(field)")
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }
        }
    }

    private func horizontalBarBody(points: [ToneIRChartPoint]) -> some View {
        let maxVal = max(points.map(\.value).max() ?? 1, 1)
        return Group {
            if points.isEmpty {
                emptyWidgetHint
            } else {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    ForEach(Array(points.prefix(8).enumerated()), id: \.offset) { _, pt in
                        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                            HStack {
                                Text(pt.label)
                                    .toneFont(.xs, weight: .medium)
                                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                    .lineLimit(1)
                                Spacer()
                                Text(formatMetricNumber(pt.value))
                                    .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                            }
                            ProgressView(value: min(max(pt.value / maxVal, 0), 1), total: 1.0)
                                .tint(theme.colors.chart1.color(for: colorScheme))
                        }
                    }
                }
            }
        }
    }

    private func scatterBody(points: [TableAggregateScatterPoint]) -> some View {
        Group {
            if points.isEmpty {
                emptyWidgetHint
            } else {
                Chart(Array(points.enumerated()), id: \.offset) { _, pt in
                    PointMark(x: .value("X", pt.x), y: .value("Y", pt.y))
                        .foregroundStyle(theme.colors.chart4.color(for: colorScheme))
                }
                .frame(height: 180)
            }
        }
    }

    private func wordCloudBody(words: [TableAggregateWordFrequency]) -> some View {
        let maxCount = max(words.map(\.count).max() ?? 1, 1)
        return Group {
            if words.isEmpty {
                emptyWidgetHint
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 76), spacing: ToneTokens.Spacing.space2)], alignment: .leading, spacing: ToneTokens.Spacing.space2) {
                    ForEach(Array(words.prefix(24).enumerated()), id: \.offset) { _, item in
                        let weightRatio = Double(item.count) / Double(maxCount)
                        HStack(spacing: ToneTokens.Spacing.space1) {
                            Text(item.word)
                                .toneFont(weightRatio > 0.65 ? .base : .xs, weight: weightRatio > 0.5 ? .semibold : .medium)
                                .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                                .lineLimit(1)
                            Text("\(item.count)")
                                .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
                        }
                        .padding(.horizontal, ToneTokens.Spacing.space2)
                        .padding(.vertical, ToneTokens.Spacing.space1_5)
                        .background(theme.colors.bgSubtle.color(for: colorScheme))
                        .toneClippedCapsule()
                        .toneCapsuleBorder(theme.colors.border.color(for: colorScheme), lineWidth: 1.0)
                    }
                }
            }
        }
    }

    private func progressGoalBody(widget: TableDashboardWidgetSpec, response: TableAggregateResponse?) -> some View {
        let current = primaryMetricValue(from: response) ?? 0
        let target = max(widget.targetValue ?? 100, 1)
        let ratio = min(max(current / target, 0), 1)
        return VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            HStack {
                Text("\(formatMetricNumber(current)) / \(formatMetricNumber(target))")
                    .toneFont(.base, weight: .semibold, monospacedDigits: true)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Spacer()
                Text(String(format: "%.0f%%", ratio * 100))
                    .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                    .foregroundStyle(theme.colors.successInk.color(for: colorScheme))
            }
            ProgressView(value: ratio, total: 1.0)
                .tint(theme.colors.successSolid.color(for: colorScheme))
        }
    }

    private func embeddedViewBody(widget: TableDashboardWidgetSpec) -> some View {
        let targetView = viewModel.views.first(where: { $0.id == widget.embeddedViewID })
        return HStack(spacing: ToneTokens.Spacing.space3) {
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space1) {
                Text(targetView?.name ?? "关联视图")
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                Text("共 \(viewModel.totalRecords) 条记录")
                    .toneFont(.xs, weight: .regular, monospacedDigits: true)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }
            Spacer()
            if let targetView {
                ToneButton("打开视图", variant: .secondary) {
                    viewModel.selectView(targetView)
                }
            }
        }
    }

    private var emptyWidgetHint: some View {
        Text("暂无可展示数据")
            .toneFont(.xs, weight: .regular)
            .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            .frame(maxWidth: .infinity, minHeight: 72)
    }

    private func loadAllWidgets() async {
        isLoadingWidgets = true
        var next: [String: TableAggregateResponse] = [:]
        for widget in widgets {
            guard let req = buildAggregateRequest(for: widget) else { continue }
            if let res = try? await viewModel.runAggregate(request: req) {
                next[widget.id] = res
            }
        }
        responsesByWidgetID = next
        isLoadingWidgets = false
    }

    private func buildAggregateRequest(for widget: TableDashboardWidgetSpec) -> TableAggregateRequest? {
        switch widget.kind {
        case "text", "text_note", "note", "embedded_view", "view":
            return nil
        case "scatter":
            guard let x = widget.xField, let y = widget.yField else { return nil }
            return TableAggregateRequest(
                limit: widget.limit ?? 200,
                mode: .scatter,
                xField: x,
                yField: y,
                labelField: widget.labelField
            )
        case "wordcloud", "word_cloud":
            let textKey = widget.textField ?? widget.groupByField ?? viewModel.orderedFields.first?.fieldKey
            guard let textKey else { return nil }
            return TableAggregateRequest(
                limit: widget.limit ?? 40,
                mode: .wordcloud,
                textField: textKey
            )
        default:
            var metrics = [TableAggregateMetric(alias: "m0", op: widget.metricOp, field: widget.metricField)]
            if let secOp = widget.secondaryMetricOp {
                metrics.append(TableAggregateMetric(alias: "m1", op: secOp, field: widget.secondaryMetricField))
            }
            let groupBy = widget.groupByField.map { TableAggregateGroupBy(field: $0, timeBucket: widget.timeBucket) }
            return TableAggregateRequest(
                groupBy: groupBy,
                metrics: metrics,
                limit: widget.limit ?? 20,
                mode: .grouped
            )
        }
    }

    private func primaryMetricValue(from response: TableAggregateResponse?) -> Double? {
        guard let row = response?.rows.first else { return nil }
        return row.metrics["m0"]?.doubleValue ?? row.metrics.values.first?.doubleValue
    }

    private func chartPoints(from response: TableAggregateResponse?) -> [ToneIRChartPoint] {
        guard let rows = response?.rows else { return [] }
        return rows.map { row in
            let label = ResilientDecode.nonBlank(row.group.displayString) ?? "未分组"
            let val = row.metrics["m0"]?.doubleValue ?? row.metrics.values.first?.doubleValue ?? 0
            let sec = row.metrics["m1"]?.doubleValue
            return ToneIRChartPoint(label: label, value: val, secondary: sec)
        }
    }

    private func formatMetricNumber(_ value: Double) -> String {
        if value.rounded() == value && abs(value) < 1_000_000_000 {
            return "\(Int64(value))"
        }
        return String(format: "%.2f", value)
    }
}
