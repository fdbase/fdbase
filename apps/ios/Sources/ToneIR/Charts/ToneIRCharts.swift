import Charts
import FDBCore
import SwiftUI
import ToneUI

/// Native renderer for all 9 canonical Tone UI L3 chart types:
/// - Apple Swift Charts (`LineArea`, `Bar`, `Combo`, `Donut`, `Heatmap`) — preserves built-in iOS Audio Graphs & mark-level VoiceOver
/// - SwiftUI `Canvas` / `Shape` (`Funnel`, `MatrixHeatmap`, `RadialGauge`, `BreakdownBar`)
public struct ToneChartView: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let spec: ToneIRChartSpec
    private let title: String?

    public init(spec: ToneIRChartSpec, title: String? = nil) {
        self.spec = spec
        self.title = title
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            if let title, !title.isEmpty {
                Text(title)
                    .toneFont(.base, weight: .semibold)
                    .foregroundStyle(theme.colors.ink.color(for: colorScheme))
            }

            if spec.data.isEmpty {
                emptyChartPlaceholder
            } else if let chartType = spec.resolvedChartType {
                chartBody(for: chartType)
            } else {
                ToneInlineBanner(
                    title: "暂不支持此图表类型",
                    message: "当前版本无法展示该图表，请更新应用或在网页端查看。",
                    tone: .warning
                )
            }
        }
    }

    @ViewBuilder
    private func chartBody(for chartType: ToneIRChartType) -> some View {
        switch chartType {
        case .lineArea:
            ToneLineAreaChart(points: spec.data)
        case .bar:
            ToneBarChart(points: spec.data)
        case .combo:
            ToneComboChart(points: spec.data)
        case .donut:
            ToneDonutChart(points: spec.data)
        case .heatmap:
            ToneHeatmapChart(points: spec.data)
        case .funnel:
            ToneFunnelChart(points: spec.data)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary(for: chartType))
        case .matrixHeatmap:
            ToneMatrixHeatmapChart(points: spec.data)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary(for: chartType))
        case .radialGauge:
            ToneRadialGaugeChart(points: spec.data)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary(for: chartType))
        case .breakdownBar:
            ToneBreakdownBarChart(points: spec.data)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary(for: chartType))
        }
    }

    private var emptyChartPlaceholder: some View {
        VStack(spacing: ToneTokens.Spacing.space2) {
            Image(systemName: "chart.bar")
                .font(.system(size: ToneTokens.TouchTargets.iconLg, weight: .regular))
                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                .accessibilityHidden(true)
            Text("暂无可展示的图表数据")
                .toneFont(.caption, weight: .regular)
                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
        }
        .frame(maxWidth: .infinity, minHeight: 140)
        .background(theme.colors.bgSubtle.color(for: colorScheme))
        .toneClipped(.md)
        .overlay(
            RoundedRectangle(cornerRadius: ToneTokens.Radii.md, style: .continuous)
                .strokeBorder(
                    theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                    style: StrokeStyle(lineWidth: 1.0, dash: [5, 4])
                )
        )
    }

    private func accessibilitySummary(for chartType: ToneIRChartType) -> String {
        let heading = title ?? chartType.rawValue
        let preview = spec.data.prefix(4).map { "\($0.label) \(ToneChartFormatting.number($0.value))" }.joined(separator: "，")
        return "\(heading)，共 \(spec.data.count) 项数据：\(preview)"
    }
}

// MARK: - Indexed Chart Datum & Helpers

private struct IndexedChartDatum: Identifiable {
    let id: Int
    let label: String
    let uniqueCategory: String
    let value: Double
    let secondary: Double?
    let row: String?
    let col: String?
}

private enum ToneChartFormatting {
    static func number(_ value: Double) -> String {
        if abs(value) >= 1_000_000 {
            return String(format: "%.1fM", value / 1_000_000)
        }
        if abs(value) >= 10_000 {
            return String(format: "%.1fK", value / 1_000)
        }
        if value.rounded() == value {
            return String(format: "%.0f", value)
        }
        return String(format: "%.1f", value)
    }

    static func percent(_ ratio: Double) -> String {
        String(format: "%.0f%%", min(max(ratio * 100.0, 0.0), 100.0))
    }

    static func indexed(_ points: [ToneIRChartPoint]) -> [IndexedChartDatum] {
        var labelOccurrences: [String: Int] = [:]
        return points.enumerated().map { idx, pt in
            let seen = labelOccurrences[pt.label, default: 0]
            labelOccurrences[pt.label] = seen + 1
            let uniqueCat = seen == 0 ? pt.label : "\(pt.label) (\(seen + 1))"
            return IndexedChartDatum(
                id: idx,
                label: pt.label,
                uniqueCategory: uniqueCat,
                value: pt.value,
                secondary: pt.secondary,
                row: pt.row,
                col: pt.col
            )
        }
    }

    static func tickIndices(count: Int, maxTicks: Int = 5) -> [Int] {
        guard count > 0 else { return [] }
        if count <= maxTicks {
            return Array(0..<count)
        }
        let step = max(1, (count - 1) / max(maxTicks - 1, 1))
        var ticks = Array(stride(from: 0, to: count, by: step))
        if ticks.last != count - 1 {
            ticks.append(count - 1)
        }
        return ticks
    }

    static func sequentialBucketValue(
        for value: Double,
        minVal: Double,
        maxVal: Double,
        palette: ToneColorPalette,
        colorScheme: ColorScheme
    ) -> ToneColorValue {
        let seq = palette.chartSequential
        guard !seq.isEmpty else { return palette.chart1.value(for: colorScheme) }
        let span = max(maxVal - minVal, 0.0001)
        let normalized = min(max((value - minVal) / span, 0.0), 1.0)
        let bucket = min(Int((normalized * Double(seq.count)).rounded(.down)), seq.count - 1)
        return seq[max(bucket, 0)].value(for: colorScheme)
    }

    static func sequentialColor(
        for value: Double,
        minVal: Double,
        maxVal: Double,
        palette: ToneColorPalette,
        colorScheme: ColorScheme
    ) -> Color {
        sequentialBucketValue(
            for: value,
            minVal: minVal,
            maxVal: maxVal,
            palette: palette,
            colorScheme: colorScheme
        ).color
    }

    static func seriesColor(
        at index: Int,
        palette: ToneColorPalette,
        colorScheme: ColorScheme
    ) -> Color {
        let series = palette.chartSeries
        guard !series.isEmpty else { return palette.chart1.color(for: colorScheme) }
        return series[index % series.count].color(for: colorScheme)
    }
}

// MARK: - 1. LineArea (LTTB decimation + vectorized iOS 18 AreaPlot/LinePlot + interactive crosshair)

private struct ToneLineAreaChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let data: [IndexedChartDatum]
    private let ticks: [Int]

    @State private var selectedIndex: Int?

    init(points: [ToneIRChartPoint]) {
        let decimated = ToneChartLTTB.decimateCached(points, threshold: ToneChartLTTB.defaultThreshold)
        let indexedData = ToneChartFormatting.indexed(decimated)
        self.data = indexedData
        self.ticks = ToneChartFormatting.tickIndices(count: indexedData.count)
    }

    var body: some View {
        let strokeColor = theme.colors.chart1.color(for: colorScheme)
        let areaFill = LinearGradient(
            colors: [strokeColor.opacity(0.14), strokeColor.opacity(0.0)],
            startPoint: .top,
            endPoint: .bottom
        )
        let clampedSelection = selectedIndex.flatMap { idx in
            (idx >= 0 && idx < data.count) ? data[idx] : nil
        }

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            if let selected = clampedSelection {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(selected.label)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    Text(ToneChartFormatting.number(selected.value))
                        .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }
                .padding(.horizontal, ToneTokens.Spacing.space2)
                .padding(.vertical, ToneTokens.Spacing.space1)
                .background(theme.colors.bgElevated.color(for: colorScheme))
                .toneClipped(.sm)
                .toneBorder(
                    theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.sm,
                    lineWidth: 1.0
                )
            }

            Chart {
                if data.count > 48 {
                    AreaPlot(
                        data,
                        x: .value("序号", \.id),
                        y: .value("数值", \.value)
                    )
                    .interpolationMethod(.monotone)
                    .foregroundStyle(areaFill)

                    LinePlot(
                        data,
                        x: .value("序号", \.id),
                        y: .value("数值", \.value)
                    )
                    .interpolationMethod(.monotone)
                    .lineStyle(StrokeStyle(lineWidth: 2.0, lineCap: .round))
                    .foregroundStyle(strokeColor)
                } else {
                    ForEach(data) { item in
                        AreaMark(
                            x: .value("序号", item.id),
                            y: .value("数值", item.value)
                        )
                        .interpolationMethod(.monotone)
                        .foregroundStyle(areaFill)

                        LineMark(
                            x: .value("序号", item.id),
                            y: .value("数值", item.value)
                        )
                        .interpolationMethod(.monotone)
                        .lineStyle(StrokeStyle(lineWidth: 2.0, lineCap: .round))
                        .foregroundStyle(strokeColor)
                        .accessibilityLabel(item.label)
                        .accessibilityValue(ToneChartFormatting.number(item.value))

                        if data.count <= 24 {
                            PointMark(
                                x: .value("序号", item.id),
                                y: .value("数值", item.value)
                            )
                            .symbolSize(24)
                            .foregroundStyle(strokeColor)
                        }
                    }
                }

                if let selected = clampedSelection {
                    RuleMark(x: .value("选中", selected.id))
                        .lineStyle(StrokeStyle(lineWidth: 1.0, dash: [4, 3]))
                        .foregroundStyle(theme.colors.borderStrong.color(for: colorScheme))

                    PointMark(
                        x: .value("选中", selected.id),
                        y: .value("数值", selected.value)
                    )
                    .symbolSize(48)
                    .foregroundStyle(strokeColor)
                }
            }
            .chartXSelection(value: $selectedIndex)
            .chartYAxis {
                AxisMarks(position: .leading) { _ in
                    AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                        .foregroundStyle(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                    AxisValueLabel()
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
            }
            .chartXAxis {
                AxisMarks(values: ticks) { value in
                    if let idx = value.as(Int.self), idx >= 0, idx < data.count {
                        AxisValueLabel {
                            Text(data[idx].label)
                                .toneFont(.xs, weight: .regular)
                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                .lineLimit(1)
                        }
                    }
                }
            }
            .frame(height: 196)
            .sensoryFeedback(.selection, trigger: selectedIndex)
        }
    }
}

// MARK: - 2. Bar (Swift Charts: horizontally scrollable on > 6 categories + interactive selection)

private struct ToneBarChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    @State private var selectedCategory: String?

    var body: some View {
        let data = ToneChartFormatting.indexed(points)
        let barColor = theme.colors.chart1.color(for: colorScheme)
        let selectedDatum = selectedCategory.flatMap { cat in
            data.first { $0.uniqueCategory == cat }
        }

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            if let selectedDatum {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(selectedDatum.label)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    Text(ToneChartFormatting.number(selectedDatum.value))
                        .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }
                .padding(.horizontal, ToneTokens.Spacing.space2)
                .padding(.vertical, ToneTokens.Spacing.space1)
                .background(theme.colors.bgElevated.color(for: colorScheme))
                .toneClipped(.sm)
                .toneBorder(
                    theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.sm,
                    lineWidth: 1.0
                )
            }

            let baseChart = Chart(data) { item in
                BarMark(
                    x: .value("类别", item.uniqueCategory),
                    y: .value("数值", item.value)
                )
                .foregroundStyle(
                    selectedCategory == nil || selectedCategory == item.uniqueCategory
                        ? barColor
                        : barColor.opacity(0.45)
                )
                .clipShape(RoundedRectangle(cornerRadius: ToneTokens.Spacing.space1, style: .continuous))
                .accessibilityLabel(item.label)
                .accessibilityValue(ToneChartFormatting.number(item.value))
            }
            .chartXSelection(value: $selectedCategory)
            .chartYAxis {
                AxisMarks(position: .leading) { _ in
                    AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                        .foregroundStyle(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                    AxisValueLabel()
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
            }
            .chartXAxis {
                AxisMarks { _ in
                    AxisValueLabel()
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
            }
            .frame(height: 196)
            .sensoryFeedback(.selection, trigger: selectedCategory)

            if data.count > 6 {
                baseChart
                    .chartScrollableAxes(.horizontal)
                    .chartXVisibleDomain(length: 6)
            } else {
                baseChart
            }
        }
    }
}

// MARK: - 3. Combo (BarMark + LineMark + trailing secondary ratio axis + interactive selection)

private struct ToneComboChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    @State private var selectedCategory: String?

    var body: some View {
        let data = ToneChartFormatting.indexed(points)
        let primaryMax = max(data.map(\.value).max() ?? 1.0, 1.0)
        let secondaryValues = data.compactMap(\.secondary)
        let secondaryMax = max(secondaryValues.max() ?? 1.0, 0.0001)
        let isRatioSecondary = secondaryMax <= 1.5
        let barColor = theme.colors.chart2.color(for: colorScheme)
        let lineColor = theme.colors.chart4.color(for: colorScheme)
        let selectedDatum = selectedCategory.flatMap { cat in
            data.first { $0.uniqueCategory == cat }
        }

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            HStack(spacing: ToneTokens.Spacing.space4) {
                legendSwatch(color: barColor, label: "主指标")
                if !secondaryValues.isEmpty {
                    legendSwatch(color: lineColor, label: "比率趋势")
                }
                Spacer()
                if let selectedDatum {
                    let secSummary: String = {
                        guard let sec = selectedDatum.secondary else { return "" }
                        let formatted = isRatioSecondary ? ToneChartFormatting.percent(sec) : ToneChartFormatting.number(sec)
                        return " / \(formatted)"
                    }()
                    Text("\(selectedDatum.label)：\(ToneChartFormatting.number(selectedDatum.value))\(secSummary)")
                        .toneFont(.xs, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }
            }

            Chart(data) { item in
                BarMark(
                    x: .value("类别", item.uniqueCategory),
                    y: .value("主指标", item.value)
                )
                .foregroundStyle(barColor)
                .clipShape(RoundedRectangle(cornerRadius: ToneTokens.Spacing.space1, style: .continuous))
                .accessibilityLabel(item.label)
                .accessibilityValue(ToneChartFormatting.number(item.value))

                if let sec = item.secondary {
                    let scaled = (sec / secondaryMax) * primaryMax
                    LineMark(
                        x: .value("类别", item.uniqueCategory),
                        y: .value("比率趋势", scaled)
                    )
                    .interpolationMethod(.monotone)
                    .lineStyle(StrokeStyle(lineWidth: 2.0, lineCap: .round))
                    .foregroundStyle(lineColor)

                    if data.count <= 24 {
                        PointMark(
                            x: .value("类别", item.uniqueCategory),
                            y: .value("比率趋势", scaled)
                        )
                        .symbolSize(24)
                        .foregroundStyle(lineColor)
                    }
                }
            }
            .chartXSelection(value: $selectedCategory)
            .chartYAxis {
                AxisMarks(position: .leading) { _ in
                    AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                        .foregroundStyle(theme.colors.borderColor(subtle: true, for: colorScheme, contrast: colorSchemeContrast))
                    AxisValueLabel()
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
                if !secondaryValues.isEmpty {
                    AxisMarks(position: .trailing) { mark in
                        if let scaledVal = mark.as(Double.self) {
                            let unscaled = (scaledVal / primaryMax) * secondaryMax
                            AxisValueLabel {
                                Text(
                                    isRatioSecondary
                                        ? ToneChartFormatting.percent(unscaled)
                                        : ToneChartFormatting.number(unscaled)
                                )
                                .toneFont(.xs, weight: .regular, monospacedDigits: true)
                                .foregroundStyle(lineColor)
                            }
                        }
                    }
                }
            }
            .frame(height: 196)
            .sensoryFeedback(.selection, trigger: selectedCategory)
        }
    }

    private func legendSwatch(color: Color, label: String) -> some View {
        HStack(spacing: ToneTokens.Spacing.space1_5) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
            Text(label)
                .toneFont(.xs, weight: .medium)
                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
        }
    }
}

// MARK: - 4. Donut (Swift Charts: SectorMark(innerRadius: .ratio(0.62)))

private struct ToneDonutChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    var body: some View {
        let data = ToneChartFormatting.indexed(points)
        let total = max(data.reduce(0.0) { $0 + max($1.value, 0.0) }, 0.0001)

        VStack(spacing: ToneTokens.Spacing.space4) {
            ZStack {
                Chart(data) { item in
                    SectorMark(
                        angle: .value("数值", max(item.value, 0.0)),
                        innerRadius: .ratio(0.62),
                        angularInset: 1.5
                    )
                    .foregroundStyle(
                        ToneChartFormatting.seriesColor(
                            at: item.id,
                            palette: theme.colors,
                            colorScheme: colorScheme
                        )
                    )
                    .accessibilityLabel(item.label)
                    .accessibilityValue("\(ToneChartFormatting.number(item.value))，占比 \(ToneChartFormatting.percent(max(item.value, 0.0) / total))")
                }
                .frame(height: 184)

                VStack(spacing: ToneTokens.Spacing.space0_5) {
                    Text(ToneChartFormatting.number(total))
                        .toneFont(.xl, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Text("总计")
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
                .accessibilityHidden(true)
            }

            VStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(data) { item in
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Circle()
                            .fill(
                                ToneChartFormatting.seriesColor(
                                    at: item.id,
                                    palette: theme.colors,
                                    colorScheme: colorScheme
                                )
                            )
                            .frame(width: 8, height: 8)
                        Text(item.label)
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        Spacer()
                        Text(ToneChartFormatting.number(item.value))
                            .toneFont(.sm, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        Text(ToneChartFormatting.percent(max(item.value, 0.0) / total))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            .frame(minWidth: 40, alignment: .trailing)
                    }
                }
            }
        }
    }
}

// MARK: - 5. Heatmap (Swift Charts: full-fidelity RectangleMark + horizontal scroll + interactive tooltip)

private struct ToneHeatmapChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private let data: [IndexedChartDatum]
    private let minVal: Double
    private let maxVal: Double

    @State private var selectedCategory: String?

    init(points: [ToneIRChartPoint]) {
        let indexedData = ToneChartFormatting.indexed(points)
        self.data = indexedData
        self.minVal = indexedData.map(\.value).min() ?? 0.0
        self.maxVal = indexedData.map(\.value).max() ?? 1.0
    }

    var body: some View {
        let selectedDatum = selectedCategory.flatMap { cat in
            data.first { $0.uniqueCategory == cat }
        }

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space2) {
            if let selectedDatum {
                HStack(spacing: ToneTokens.Spacing.space2) {
                    Text(selectedDatum.label)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                    Text(ToneChartFormatting.number(selectedDatum.value))
                        .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                }
                .padding(.horizontal, ToneTokens.Spacing.space2)
                .padding(.vertical, ToneTokens.Spacing.space1)
                .background(theme.colors.bgElevated.color(for: colorScheme))
                .toneClipped(.sm)
                .toneBorder(
                    theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast),
                    radius: ToneTokens.Radii.sm,
                    lineWidth: 1.0
                )
            }

            let baseChart = Chart(data) { item in
                let cellColor = ToneChartFormatting.sequentialColor(
                    for: item.value,
                    minVal: minVal,
                    maxVal: maxVal,
                    palette: theme.colors,
                    colorScheme: colorScheme
                )
                RectangleMark(
                    x: .value("时间", item.uniqueCategory),
                    y: .value("强度", "活跃")
                )
                .foregroundStyle(
                    selectedCategory == nil || selectedCategory == item.uniqueCategory
                        ? cellColor
                        : cellColor.opacity(0.45)
                )
                .clipShape(RoundedRectangle(cornerRadius: ToneTokens.Spacing.space1, style: .continuous))
                .accessibilityLabel(item.label)
                .accessibilityValue(ToneChartFormatting.number(item.value))
            }
            .chartXSelection(value: $selectedCategory)
            .chartYAxis(.hidden)
            .chartXAxis {
                AxisMarks { _ in
                    AxisValueLabel()
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
            }
            .frame(height: 88)
            .sensoryFeedback(.selection, trigger: selectedCategory)

            if data.count > 10 {
                baseChart
                    .chartScrollableAxes(.horizontal)
                    .chartXVisibleDomain(length: 10)
            } else {
                baseChart
            }

            HStack(spacing: ToneTokens.Spacing.space1_5) {
                Text("低")
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                ForEach(0..<theme.colors.chartSequential.count, id: \.self) { idx in
                    RoundedRectangle(cornerRadius: ToneTokens.Spacing.space0_5, style: .continuous)
                        .fill(theme.colors.chartSequential[idx].color(for: colorScheme))
                        .frame(width: 14, height: 10)
                }
                Text("高")
                    .toneFont(.xs, weight: .regular)
                    .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
            }
        }
    }
}

// MARK: - 6. Funnel (SwiftUI Canvas)

private struct ToneFunnelChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    var body: some View {
        let data = ToneChartFormatting.indexed(points)
        let peak = max(data.map(\.value).max() ?? 1.0, 0.0001)
        let stageColors = data.map {
            ToneChartFormatting.seriesColor(at: $0.id, palette: theme.colors, colorScheme: colorScheme)
        }

        VStack(spacing: ToneTokens.Spacing.space2) {
            Canvas { context, size in
                let count = data.count
                guard count > 0 else { return }
                let gap: CGFloat = 4.0
                let rowHeight = max((size.height - gap * CGFloat(max(count - 1, 0))) / CGFloat(count), 18.0)

                for idx in 0..<count {
                    let topRatio = CGFloat(min(max(data[idx].value / peak, 0.16), 1.0))
                    let nextValue = idx + 1 < count ? data[idx + 1].value : data[idx].value * 0.82
                    let bottomRatio = CGFloat(min(max(nextValue / peak, 0.14), 1.0))

                    let y0 = CGFloat(idx) * (rowHeight + gap)
                    let y1 = y0 + rowHeight
                    let topWidth = size.width * topRatio
                    let bottomWidth = size.width * bottomRatio
                    let topX = (size.width - topWidth) / 2.0
                    let bottomX = (size.width - bottomWidth) / 2.0

                    var path = Path()
                    path.move(to: CGPoint(x: topX, y: y0))
                    path.addLine(to: CGPoint(x: topX + topWidth, y: y0))
                    path.addLine(to: CGPoint(x: bottomX + bottomWidth, y: y1))
                    path.addLine(to: CGPoint(x: bottomX, y: y1))
                    path.closeSubpath()

                    context.fill(path, with: .color(stageColors[idx]))
                }
            }
            .frame(height: CGFloat(max(data.count, 1)) * 34.0)

            VStack(spacing: ToneTokens.Spacing.space1_5) {
                ForEach(data) { item in
                    let conversion = item.value / peak
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Circle()
                            .fill(stageColors[item.id])
                            .frame(width: 8, height: 8)
                        Text(item.label)
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        Spacer()
                        Text(ToneChartFormatting.number(item.value))
                            .toneFont(.sm, weight: .semibold, monospacedDigits: true)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        Text(ToneChartFormatting.percent(conversion))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            .frame(minWidth: 42, alignment: .trailing)
                    }
                }
            }
        }
    }
}

// MARK: - 7. MatrixHeatmap (sticky row headers + single-pass Canvas cell & WCAG ink rendering)

private struct ToneMatrixHeatmapChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    private struct MatrixCellRenderSpec {
        let fill: Color
        let ink: Color
        let text: String
    }

    var body: some View {
        let rows = orderedUnique(points.map { $0.row ?? $0.label })
        let cols = orderedUnique(points.map { $0.col ?? "值" })
        let minVal = points.map(\.value).min() ?? 0.0
        let maxVal = points.map(\.value).max() ?? 1.0
        let lookup = Dictionary(
            points.map { ("\($0.row ?? $0.label)|\($0.col ?? "值")", $0.value) },
            uniquingKeysWith: { _, latest in latest }
        )
        let fallbackBg = theme.colors.bgSubtle.value(for: colorScheme)
        let cellSpecs: [[MatrixCellRenderSpec]] = rows.map { row in
            cols.map { col in
                if let val = lookup["\(row)|\(col)"] {
                    let bgValue = ToneChartFormatting.sequentialBucketValue(
                        for: val,
                        minVal: minVal,
                        maxVal: maxVal,
                        palette: theme.colors,
                        colorScheme: colorScheme
                    )
                    let bestInk = ToneContrast.bestInk(on: bgValue)
                    return MatrixCellRenderSpec(
                        fill: bgValue.color,
                        ink: bestInk.color,
                        text: ToneChartFormatting.number(val)
                    )
                }
                return MatrixCellRenderSpec(
                    fill: fallbackBg.color,
                    ink: ToneContrast.bestInk(on: fallbackBg).color,
                    text: "—"
                )
            }
        }

        let headerHeight: CGFloat = 20.0
        let cellHeight: CGFloat = 36.0
        let cellWidth: CGFloat = 76.0
        let gap: CGFloat = 4.0

        HStack(alignment: .top, spacing: ToneTokens.Spacing.space2) {
            // Sticky row-header column pinned outside horizontal ScrollView
            VStack(alignment: .leading, spacing: gap) {
                Color.clear
                    .frame(width: 68, height: headerHeight)

                ForEach(rows, id: \.self) { row in
                    Text(row)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        .frame(width: 68, height: cellHeight, alignment: .leading)
                        .lineLimit(1)
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: gap) {
                    HStack(spacing: gap) {
                        ForEach(cols, id: \.self) { col in
                            Text(col)
                                .toneFont(.xs, weight: .medium)
                                .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                                .frame(width: cellWidth, height: headerHeight, alignment: .center)
                                .lineLimit(1)
                        }
                    }

                    Canvas { context, _ in
                        for (rIdx, rowCells) in cellSpecs.enumerated() {
                            for (cIdx, spec) in rowCells.enumerated() {
                                let rect = CGRect(
                                    x: CGFloat(cIdx) * (cellWidth + gap),
                                    y: CGFloat(rIdx) * (cellHeight + gap),
                                    width: cellWidth,
                                    height: cellHeight
                                )
                                let path = Path(roundedRect: rect, cornerRadius: ToneTokens.Radii.sm, style: .continuous)
                                context.fill(path, with: .color(spec.fill))

                                let label = Text(spec.text)
                                    .font(ToneTypography.font(for: .xs, weight: .semibold).monospacedDigit())
                                    .foregroundStyle(spec.ink)
                                context.draw(
                                    label,
                                    at: CGPoint(x: rect.midX, y: rect.midY),
                                    anchor: .center
                                )
                            }
                        }
                    }
                    .frame(
                        width: CGFloat(max(cols.count, 1)) * (cellWidth + gap) - gap,
                        height: CGFloat(max(rows.count, 1)) * (cellHeight + gap) - gap
                    )
                }
            }
        }
    }

    private func orderedUnique(_ values: [String]) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for value in values where !seen.contains(value) {
            seen.insert(value)
            result.append(value)
        }
        return result
    }
}

// MARK: - 8. RadialGauge (SwiftUI Canvas, accurate 0.0...1.0 & multi-slice denominator math)

private struct ToneRadialGaugeChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    var body: some View {
        let ratio = ToneChartLTTB.radialGaugeRatio(for: points)
        let primaryLabel = points.first?.label ?? "进度"
        let trackColor = theme.colors.borderColor(subtle: false, for: colorScheme, contrast: colorSchemeContrast)
        let activeColor = ratio >= 0.85
            ? theme.colors.chart4.color(for: colorScheme)
            : theme.colors.chart5.color(for: colorScheme)

        VStack(spacing: ToneTokens.Spacing.space2) {
            ZStack {
                Canvas { context, size in
                    let lineWidth: CGFloat = 12.0
                    let radius = min(size.width, size.height) / 2.0 - lineWidth
                    let center = CGPoint(x: size.width / 2.0, y: size.height / 2.0 + 10.0)
                    let startAngle = Angle.degrees(135)
                    let endAngle = Angle.degrees(405)
                    let sweepAngle = Angle.degrees(135.0 + 270.0 * ratio)

                    var trackPath = Path()
                    trackPath.addArc(
                        center: center,
                        radius: radius,
                        startAngle: startAngle,
                        endAngle: endAngle,
                        clockwise: false
                    )
                    context.stroke(
                        trackPath,
                        with: .color(trackColor),
                        style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                    )

                    var progressPath = Path()
                    progressPath.addArc(
                        center: center,
                        radius: radius,
                        startAngle: startAngle,
                        endAngle: sweepAngle,
                        clockwise: false
                    )
                    context.stroke(
                        progressPath,
                        with: .color(activeColor),
                        style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                    )
                }
                .frame(height: 168)

                VStack(spacing: ToneTokens.Spacing.space0_5) {
                    Text(ToneChartFormatting.percent(ratio))
                        .toneFont(.display2xl, weight: .semibold, monospacedDigits: true)
                        .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                    Text(primaryLabel)
                        .toneFont(.xs, weight: .medium)
                        .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                }
                .padding(.top, ToneTokens.Spacing.space3)
            }
        }
    }
}

// MARK: - 9. BreakdownBar (SwiftUI Canvas)

private struct ToneBreakdownBarChart: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    let points: [ToneIRChartPoint]

    var body: some View {
        let data = ToneChartFormatting.indexed(points)
        let total = max(data.reduce(0.0) { $0 + max($1.value, 0.0) }, 0.0001)
        let segmentColors = data.map {
            ToneChartFormatting.seriesColor(at: $0.id, palette: theme.colors, colorScheme: colorScheme)
        }

        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            Canvas { context, size in
                let gap: CGFloat = 2.0
                let totalGap = gap * CGFloat(max(data.count - 1, 0))
                let usableWidth = max(size.width - totalGap, 1.0)
                var xCursor: CGFloat = 0.0

                for (idx, item) in data.enumerated() {
                    let fraction = CGFloat(max(item.value, 0.0) / total)
                    let segWidth = max(usableWidth * fraction, 2.0)
                    let rect = CGRect(x: xCursor, y: 0, width: segWidth, height: size.height)
                    let path = Path(roundedRect: rect, cornerRadius: size.height / 2.0, style: .continuous)
                    context.fill(path, with: .color(segmentColors[idx]))
                    xCursor += segWidth + gap
                }
            }
            .frame(height: 10.0)

            VStack(spacing: ToneTokens.Spacing.space2) {
                ForEach(data) { item in
                    HStack(spacing: ToneTokens.Spacing.space2) {
                        Circle()
                            .fill(segmentColors[item.id])
                            .frame(width: 8, height: 8)
                        Text(item.label)
                            .toneFont(.sm, weight: .medium)
                            .foregroundStyle(theme.colors.ink.color(for: colorScheme))
                        Spacer()
                        Text(ToneChartFormatting.number(item.value))
                            .toneFont(.sm, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
                        Text(ToneChartFormatting.percent(max(item.value, 0.0) / total))
                            .toneFont(.xs, weight: .medium, monospacedDigits: true)
                            .foregroundStyle(theme.colors.mutedInkColor(for: colorScheme, contrast: colorSchemeContrast))
                            .frame(minWidth: 40, alignment: .trailing)
                    }
                }
            }
        }
    }
}
