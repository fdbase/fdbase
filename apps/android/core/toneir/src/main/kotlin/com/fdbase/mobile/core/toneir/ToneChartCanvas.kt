package com.fdbase.mobile.core.toneir

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.fdbase.mobile.core.model.ToneIrChartKind
import com.fdbase.mobile.core.model.ToneIrChartPoint
import com.fdbase.mobile.core.model.ToneIrChartSpec
import com.fdbase.mobile.core.tone.ToneContrast
import com.fdbase.mobile.core.tone.ToneText
import com.fdbase.mobile.core.tone.ToneTheme
import com.fdbase.mobile.core.tone.tabularNums
import com.fdbase.mobile.core.tone.tokens.ToneColorPalette
import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

internal const val MAX_FUNNEL_STAGES: Int = 12
private const val DEFAULT_GAUGE_TARGET_RATIO: Double = 0.85

internal fun sanitizeChartPoints(data: List<ToneIrChartPoint>): List<ToneIrChartPoint> =
    data.mapNotNull { pt ->
        if (!pt.value.isFinite()) {
            null
        } else {
            val safeSecondary = pt.secondary?.takeIf { it.isFinite() }
            if (safeSecondary == pt.secondary) pt else pt.copy(secondary = safeSecondary)
        }
    }

internal fun capFunnelStages(
    data: List<ToneIrChartPoint>,
    maxStages: Int = MAX_FUNNEL_STAGES,
): List<ToneIrChartPoint> {
    if (data.size <= maxStages || maxStages < 2) return data
    val headCount = maxStages - 1
    val head = data.take(headCount)
    val tail = data.drop(headCount)
    val tailSum = tail.sumOf { max(it.value, 0.0) }
    return head + ToneIrChartPoint(
        label = "其余 ${tail.size} 项",
        value = tailSum,
    )
}

internal data class ZeroBaselineScale(
    val minVal: Double,
    val maxVal: Double,
    val span: Double,
    val zeroFractionFromTop: Float,
) {
    fun yFractionFromTop(value: Double): Float =
        ((maxVal - value) / span).toFloat().coerceIn(0f, 1f)

    companion object {
        fun fromValues(values: List<Double>): ZeroBaselineScale {
            val rawMin = values.minOrNull() ?: 0.0
            val rawMax = values.maxOrNull() ?: 0.0
            val minVal = min(rawMin, 0.0)
            var maxVal = max(rawMax, 0.0)
            if (abs(maxVal - minVal) < 1e-6) {
                maxVal = 1.0
            }
            val span = max(maxVal - minVal, 1e-6)
            val zeroFrac = (maxVal / span).toFloat().coerceIn(0f, 1f)
            return ZeroBaselineScale(
                minVal = minVal,
                maxVal = maxVal,
                span = span,
                zeroFractionFromTop = zeroFrac,
            )
        }
    }
}

/**
 * Allocates segment widths for [BreakdownBarChart] reserving a guaranteed minimum width
 * per segment while ensuring the sum NEVER overflows [usableWidth].
 */
internal fun computeBreakdownSegmentWidths(
    values: List<Double>,
    usableWidth: Float,
    minSegmentWidth: Float,
): List<Float> {
    if (values.isEmpty() || usableWidth <= 0f) return emptyList()
    val positives = values.map { max(it, 0.0) }
    val total = positives.sum()
    if (total <= 0.0) return List(values.size) { 0f }

    val nonZeroCount = positives.count { it > 0.0 }
    if (nonZeroCount == 0) return List(values.size) { 0f }

    val effectiveMin = min(minSegmentWidth, usableWidth / nonZeroCount.toFloat()).coerceAtLeast(0f)
    val remaining = (usableWidth - effectiveMin * nonZeroCount).coerceAtLeast(0f)

    return positives.map { v ->
        if (v <= 0.0) {
            0f
        } else {
            effectiveMin + remaining * (v / total).toFloat()
        }
    }
}

internal fun resolveRadialGaugeTargetRatio(data: List<ToneIrChartPoint>): Double {
    val rawSecondary = data.firstOrNull()?.secondary?.takeIf { it.isFinite() && it > 0.0 }
    return when {
        rawSecondary == null -> DEFAULT_GAUGE_TARGET_RATIO
        rawSecondary <= 1.0 -> rawSecondary.coerceIn(0.05, 1.0)
        else -> (rawSecondary / 100.0).coerceIn(0.05, 1.0)
    }
}

/**
 * Pure Jetpack Compose `Canvas` renderer for all 9 canonical L1 Tone IR chart kinds
 * (ZERO WebView, ZERO third-party chart libraries).
 *
 * Hardened invariants:
 * - Filters non-finite (`NaN`/`Infinity`) chart values at the entry boundary
 * - Virtualizes large `Bar` / `Heatmap` datasets via `LazyRow` and caps `Funnel` buckets to prevent
 *   Compose `Constraints` (`262,143 px`) crashes
 * - True `y = 0` baseline supporting negative values in `LineArea`, `Bar`, and `Combo`
 * - `ToneContrast.bestInkOn(fill)` contrast protection + pinned first column on `MatrixHeatmap`
 * - True `rawTotal` empty-state handling on `Donut` & `BreakdownBar` + overflow-proof segment allocation
 * - Dual inner/outer edge outline for light `chart6` arcs on `Donut` / `RadialGauge`
 * - Horizontal drag scrub + haptic ticks on `LineArea` / `Combo`, plus RTL layout mirroring
 */
@Composable
fun ToneChartCanvas(
    spec: ToneIrChartSpec,
    modifier: Modifier = Modifier,
    title: String? = null,
) {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val isDark = ToneTheme.isDark
    val kind = spec.kind
    val safeData = remember(spec.data) { sanitizeChartPoints(spec.data) }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(spacing.space3),
    ) {
        if (!title.isNullOrBlank()) {
            ToneText(
                text = title,
                color = colors.ink,
                style = ToneTheme.typography.sm,
            )
        }

        if (kind == null || safeData.isEmpty()) {
            ChartEmptyState()
            return
        }

        val summaryDescription = remember(title, kind, safeData) {
            buildChartSemanticsSummary(title, kind, safeData)
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .semantics(mergeDescendants = false) {
                    contentDescription = summaryDescription
                },
        ) {
            when (kind) {
                ToneIrChartKind.LineArea -> LineAreaChart(data = safeData, colors = colors, isDark = isDark)
                ToneIrChartKind.Bar -> BarChart(data = safeData, colors = colors, isDark = isDark)
                ToneIrChartKind.Combo -> ComboChart(data = safeData, colors = colors, isDark = isDark)
                ToneIrChartKind.Donut -> DonutChart(data = safeData, colors = colors, isDark = isDark)
                ToneIrChartKind.Funnel -> FunnelChart(data = safeData, colors = colors, isDark = isDark)
                ToneIrChartKind.Heatmap -> HeatmapChart(data = safeData, colors = colors)
                ToneIrChartKind.MatrixHeatmap -> MatrixHeatmapChart(data = safeData, colors = colors)
                ToneIrChartKind.RadialGauge -> RadialGaugeChart(data = safeData, colors = colors, isDark = isDark)
                ToneIrChartKind.BreakdownBar -> BreakdownBarChart(data = safeData, colors = colors, isDark = isDark)
            }
        }
    }
}

@Composable
private fun ChartEmptyState() {
    val colors = ToneTheme.colors
    val spacing = ToneTheme.spacing
    val shape = ToneTheme.shapes.md
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(140.dp)
            .clip(shape)
            .background(colors.bgSubtle, shape),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(modifier = Modifier.matchParentSize()) {
            val stroke = Stroke(
                width = 1.dp.toPx(),
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(10f, 8f), 0f),
            )
            drawRoundRect(
                color = colors.borderStrong,
                cornerRadius = CornerRadius(10.dp.toPx(), 10.dp.toPx()),
                style = stroke,
            )
        }
        ToneText(
            text = "暂无可展示的图表数据",
            color = colors.inkMuted,
            style = ToneTheme.typography.sm,
            modifier = Modifier.padding(spacing.space4),
        )
    }
}

@Composable
private fun LineAreaChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val haptics = LocalHapticFeedback.current
    var selectedIdx by remember(data) { mutableIntStateOf(data.lastIndex.coerceAtLeast(0)) }
    val selected = data.getOrNull(selectedIdx)
    val scale = remember(data) { ZeroBaselineScale.fromValues(data.map { it.value }) }

    fun updateSelectionFromX(xPx: Float, widthPx: Int) {
        if (data.size <= 1 || widthPx <= 0) return
        val logicalX = if (isRtl) widthPx - xPx else xPx
        val ratio = (logicalX / widthPx.toFloat()).coerceIn(0f, 1f)
        val nextIdx = (ratio * data.lastIndex).roundToInt().coerceIn(0, data.lastIndex)
        if (nextIdx != selectedIdx) {
            selectedIdx = nextIdx
            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2)) {
        if (selected != null) {
            SelectedDatumReadout(label = selected.label, value = formatCompactNumber(selected.value))
        }
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(168.dp)
                .pointerInput(data, isRtl) {
                    detectTapGestures { offset ->
                        updateSelectionFromX(offset.x, size.width)
                    }
                }
                .pointerInput(data, isRtl) {
                    detectHorizontalDragGestures { change, _ ->
                        change.consume()
                        updateSelectionFromX(change.position.x, size.width)
                    }
                },
        ) {
            val padX = 12.dp.toPx()
            val padY = 14.dp.toPx()
            val plotW = (size.width - padX * 2).coerceAtLeast(1f)
            val plotH = (size.height - padY * 2).coerceAtLeast(1f)
            val zeroY = padY + plotH * scale.zeroFractionFromTop

            // Subtle horizontal grid hairlines
            for (g in 0..2) {
                val y = padY + plotH * (g / 2f)
                drawLine(
                    color = colors.borderSubtle,
                    start = Offset(padX, y),
                    end = Offset(size.width - padX, y),
                    strokeWidth = 1.dp.toPx(),
                )
            }

            // Explicit y = 0 baseline
            drawLine(
                color = if (scale.minVal < 0.0) colors.borderStrong else colors.border,
                start = Offset(padX, zeroY),
                end = Offset(size.width - padX, zeroY),
                strokeWidth = 1.dp.toPx(),
            )

            val points = data.mapIndexed { idx, pt ->
                val rawX = if (data.size == 1) {
                    padX + plotW / 2f
                } else {
                    padX + plotW * (idx.toFloat() / data.lastIndex.toFloat())
                }
                val x = if (isRtl) size.width - rawX else rawX
                val y = padY + plotH * scale.yFractionFromTop(pt.value)
                Offset(x, y)
            }

            if (points.size >= 2) {
                val areaPath = Path().apply {
                    moveTo(points.first().x, zeroY)
                    points.forEach { lineTo(it.x, it.y) }
                    lineTo(points.last().x, zeroY)
                    close()
                }
                drawPath(path = areaPath, color = colors.chart1.copy(alpha = 0.14f))

                val linePath = Path().apply {
                    moveTo(points.first().x, points.first().y)
                    for (i in 1 until points.size) {
                        lineTo(points[i].x, points[i].y)
                    }
                }
                drawPath(
                    path = linePath,
                    color = colors.chart1,
                    style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
                )
            }

            val activeOffset = points.getOrNull(selectedIdx)
            if (activeOffset != null) {
                drawLine(
                    color = colors.borderStrong,
                    start = Offset(activeOffset.x, padY),
                    end = Offset(activeOffset.x, padY + plotH),
                    strokeWidth = 1.dp.toPx(),
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f),
                )
            }

            points.forEachIndexed { idx, pt ->
                val isSelected = idx == selectedIdx
                val dotRadius = if (isSelected) 4.5.dp.toPx() else 3.dp.toPx()
                drawCircle(color = colors.bgCard, radius = dotRadius + 1.5.dp.toPx(), center = pt)
                drawCircle(color = colors.chart1, radius = dotRadius, center = pt)
                if (!isDark && colors.chart1 == colors.chart6) {
                    drawCircle(
                        color = colors.borderControl,
                        radius = dotRadius,
                        center = pt,
                        style = Stroke(width = 1.dp.toPx()),
                    )
                }
            }
        }
        AxisLabelsRow(labels = data.map { it.label })
    }
}

@Composable
private fun BarChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    var selectedIdx by remember(data) { mutableIntStateOf(0) }
    val selected = data.getOrNull(selectedIdx)
    val scale = remember(data) { ZeroBaselineScale.fromValues(data.map { it.value }) }
    val palette = categoricalPalette(colors)
    val needsVirtualScroll = data.size > 6

    Column(verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2)) {
        if (selected != null) {
            SelectedDatumReadout(label = selected.label, value = formatCompactNumber(selected.value))
        }

        if (needsVirtualScroll) {
            // Virtualized LazyRow keeps bar + bottom label strictly aligned and avoids >262,143px Constraints crash.
            LazyRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1),
            ) {
                itemsIndexed(
                    items = data,
                    key = { idx, pt -> "${idx}_${pt.label}" },
                ) { idx, pt ->
                    val fill = if (pt.value < 0.0) colors.chartDivNeg else palette[idx % palette.size]
                    val isSelected = idx == selectedIdx
                    Column(
                        modifier = Modifier
                            .width(56.dp)
                            .clip(ToneTheme.shapes.sm)
                            .clickable { selectedIdx = idx },
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1),
                    ) {
                        Canvas(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(168.dp),
                        ) {
                            val padY = 12.dp.toPx()
                            val plotH = (size.height - padY * 2).coerceAtLeast(1f)
                            val zeroY = padY + plotH * scale.zeroFractionFromTop
                            val valY = padY + plotH * scale.yFractionFromTop(pt.value)
                            val minBarPx = 2.dp.toPx()
                            val barW = (size.width * 0.56f).coerceIn(8.dp.toPx(), 34.dp.toPx())
                            val left = (size.width - barW) / 2f
                            val cornerPx = 4.dp.toPx()

                            drawLine(
                                color = if (scale.minVal < 0.0) colors.borderStrong else colors.border,
                                start = Offset(0f, zeroY),
                                end = Offset(size.width, zeroY),
                                strokeWidth = 1.dp.toPx(),
                            )

                            val top = if (pt.value >= 0.0) min(valY, zeroY - minBarPx) else zeroY
                            val barH = max(abs(zeroY - valY), minBarPx)
                            drawRoundRect(
                                color = fill,
                                topLeft = Offset(left, top),
                                size = Size(barW, barH),
                                cornerRadius = CornerRadius(cornerPx, cornerPx),
                            )
                            if (needsLightOutline(fill, colors, isDark) || isSelected) {
                                drawRoundRect(
                                    color = if (isSelected) colors.ink else colors.borderControl,
                                    topLeft = Offset(left, top),
                                    size = Size(barW, barH),
                                    cornerRadius = CornerRadius(cornerPx, cornerPx),
                                    style = Stroke(width = 1.dp.toPx()),
                                )
                            }
                        }
                        ToneText(
                            text = pt.label,
                            color = if (isSelected) colors.ink else colors.inkFaint,
                            style = ToneTheme.typography.xs.tabularNums(),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
        } else {
            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(168.dp)
                    .pointerInput(data, isRtl) {
                        detectTapGestures { offset ->
                            if (data.isNotEmpty() && size.width > 0) {
                                val logicalX = if (isRtl) size.width - offset.x else offset.x
                                val slotW = size.width.toFloat() / data.size
                                selectedIdx = (logicalX / slotW).toInt().coerceIn(0, data.lastIndex)
                            }
                        }
                    },
            ) {
                val padY = 12.dp.toPx()
                val plotH = (size.height - padY * 2).coerceAtLeast(1f)
                val zeroY = padY + plotH * scale.zeroFractionFromTop
                val slotW = size.width / data.size
                val barW = (slotW * 0.56f).coerceIn(8.dp.toPx(), 38.dp.toPx())
                val cornerPx = 4.dp.toPx()
                val minBarPx = 2.dp.toPx()

                drawLine(
                    color = if (scale.minVal < 0.0) colors.borderStrong else colors.border,
                    start = Offset(0f, zeroY),
                    end = Offset(size.width, zeroY),
                    strokeWidth = 1.dp.toPx(),
                )

                data.forEachIndexed { idx, pt ->
                    val visualIdx = if (isRtl) data.lastIndex - idx else idx
                    val left = visualIdx * slotW + (slotW - barW) / 2f
                    val valY = padY + plotH * scale.yFractionFromTop(pt.value)
                    val top = if (pt.value >= 0.0) min(valY, zeroY - minBarPx) else zeroY
                    val barH = max(abs(zeroY - valY), minBarPx)
                    val fill = if (pt.value < 0.0) colors.chartDivNeg else palette[idx % palette.size]

                    drawRoundRect(
                        color = fill,
                        topLeft = Offset(left, top),
                        size = Size(barW, barH),
                        cornerRadius = CornerRadius(cornerPx, cornerPx),
                    )
                    if (needsLightOutline(fill, colors, isDark) || idx == selectedIdx) {
                        drawRoundRect(
                            color = if (idx == selectedIdx) colors.ink else colors.borderControl,
                            topLeft = Offset(left, top),
                            size = Size(barW, barH),
                            cornerRadius = CornerRadius(cornerPx, cornerPx),
                            style = Stroke(width = 1.dp.toPx()),
                        )
                    }
                }
            }
            Row(modifier = Modifier.fillMaxWidth()) {
                data.forEachIndexed { idx, pt ->
                    ToneText(
                        text = pt.label,
                        color = if (idx == selectedIdx) colors.ink else colors.inkFaint,
                        style = ToneTheme.typography.xs.tabularNums(),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun ComboChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val haptics = LocalHapticFeedback.current
    var selectedIdx by remember(data) { mutableIntStateOf(data.lastIndex.coerceAtLeast(0)) }
    val selected = data.getOrNull(selectedIdx)
    val primaryScale = remember(data) { ZeroBaselineScale.fromValues(data.map { it.value }) }
    val secondaryValues = remember(data) { data.mapNotNull { it.secondary } }
    val secondaryScale = remember(secondaryValues) {
        if (secondaryValues.isEmpty()) {
            ZeroBaselineScale.fromValues(listOf(0.0, 1.0))
        } else {
            ZeroBaselineScale.fromValues(secondaryValues)
        }
    }

    fun updateSelectionFromX(xPx: Float, widthPx: Int) {
        if (data.isEmpty() || widthPx <= 0) return
        val logicalX = if (isRtl) widthPx - xPx else xPx
        val slotW = widthPx.toFloat() / data.size
        val nextIdx = (logicalX / slotW).toInt().coerceIn(0, data.lastIndex)
        if (nextIdx != selectedIdx) {
            selectedIdx = nextIdx
            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (selected != null) {
                val secText = selected.secondary?.let { " / ${formatPercent(it)}" }.orEmpty()
                SelectedDatumReadout(
                    label = selected.label,
                    value = "${formatCompactNumber(selected.value)}$secText",
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space3)) {
                LegendSwatch(label = "主量", color = colors.chart2, outline = false)
                LegendSwatch(label = "比率", color = colors.chart4, outline = false)
            }
        }

        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(172.dp)
                .pointerInput(data, isRtl) {
                    detectTapGestures { offset ->
                        updateSelectionFromX(offset.x, size.width)
                    }
                }
                .pointerInput(data, isRtl) {
                    detectHorizontalDragGestures { change, _ ->
                        change.consume()
                        updateSelectionFromX(change.position.x, size.width)
                    }
                },
        ) {
            val padY = 14.dp.toPx()
            val plotH = (size.height - padY * 2).coerceAtLeast(1f)
            val zeroY = padY + plotH * primaryScale.zeroFractionFromTop
            val slotW = size.width / data.size
            val barW = (slotW * 0.48f).coerceIn(8.dp.toPx(), 36.dp.toPx())
            val cornerPx = 4.dp.toPx()
            val minBarPx = 2.dp.toPx()

            drawLine(
                color = if (primaryScale.minVal < 0.0) colors.borderStrong else colors.border,
                start = Offset(0f, zeroY),
                end = Offset(size.width, zeroY),
                strokeWidth = 1.dp.toPx(),
            )

            val linePoints = mutableListOf<Pair<Int, Offset>>()
            data.forEachIndexed { idx, pt ->
                val visualIdx = if (isRtl) data.lastIndex - idx else idx
                val centerX = visualIdx * slotW + slotW / 2f
                val left = centerX - barW / 2f
                val valY = padY + plotH * primaryScale.yFractionFromTop(pt.value)
                val top = if (pt.value >= 0.0) min(valY, zeroY - minBarPx) else zeroY
                val barH = max(abs(zeroY - valY), minBarPx)
                val barColor = if (pt.value < 0.0) colors.chartDivNeg else colors.chart2
                drawRoundRect(
                    color = barColor,
                    topLeft = Offset(left, top),
                    size = Size(barW, barH),
                    cornerRadius = CornerRadius(cornerPx, cornerPx),
                )
                if (idx == selectedIdx) {
                    drawRoundRect(
                        color = colors.ink,
                        topLeft = Offset(left, top),
                        size = Size(barW, barH),
                        cornerRadius = CornerRadius(cornerPx, cornerPx),
                        style = Stroke(width = 1.dp.toPx()),
                    )
                }

                val sec = pt.secondary
                if (sec != null) {
                    val secY = padY + plotH * secondaryScale.yFractionFromTop(sec)
                    linePoints.add(idx to Offset(centerX, secY))
                }
            }

            if (linePoints.size >= 2) {
                val path = Path().apply {
                    moveTo(linePoints.first().second.x, linePoints.first().second.y)
                    for (i in 1 until linePoints.size) {
                        lineTo(linePoints[i].second.x, linePoints[i].second.y)
                    }
                }
                drawPath(
                    path = path,
                    color = colors.chart4,
                    style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
                )
            }
            linePoints.forEach { (idx, pt) ->
                val r = if (idx == selectedIdx) 4.dp.toPx() else 3.dp.toPx()
                drawCircle(color = colors.bgCard, radius = r + 1.5.dp.toPx(), center = pt)
                drawCircle(color = colors.chart4, radius = r, center = pt)
                if (!isDark && colors.chart4 == colors.chart6) {
                    drawCircle(
                        color = colors.borderControl,
                        radius = r,
                        center = pt,
                        style = Stroke(width = 1.dp.toPx()),
                    )
                }
            }
        }
        AxisLabelsRow(labels = data.map { it.label })
    }
}

@Composable
private fun DonutChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val rawTotal = remember(data) { data.sumOf { max(it.value, 0.0) } }
    if (rawTotal <= 0.0) {
        ChartEmptyState()
        return
    }
    val palette = categoricalPalette(colors)
    val fontScale = LocalDensity.current.fontScale.coerceIn(1f, 1.45f)
    val ringSize = (164f * fontScale).dp

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space3),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier.size(ringSize),
            contentAlignment = Alignment.Center,
        ) {
            Canvas(modifier = Modifier.matchParentSize()) {
                val strokeW = size.minDimension * 0.19f
                val inset = strokeW / 2f + 2.dp.toPx()
                val arcSize = Size(size.width - inset * 2, size.height - inset * 2)
                val topLeft = Offset(inset, inset)
                var startAngle = -90f
                val positiveCount = data.count { it.value > 0.0 }
                val gapDeg = if (positiveCount > 1) 2f else 0f

                data.forEachIndexed { idx, pt ->
                    val clampedVal = max(pt.value, 0.0)
                    if (clampedVal <= 0.0) return@forEachIndexed
                    val sweep = ((clampedVal / rawTotal) * 360.0).toFloat()
                    val effectiveSweep = (sweep - gapDeg).coerceAtLeast(1f)
                    val sliceColor = palette[idx % palette.size]
                    drawArc(
                        color = sliceColor,
                        startAngle = startAngle,
                        sweepAngle = effectiveSweep,
                        useCenter = false,
                        topLeft = topLeft,
                        size = arcSize,
                        style = Stroke(width = strokeW, cap = StrokeCap.Butt),
                    )
                    if (needsLightOutline(sliceColor, colors, isDark)) {
                        drawDualArcEdgeOutline(
                            color = colors.borderControl,
                            startAngle = startAngle,
                            sweepAngle = effectiveSweep,
                            centerInset = inset,
                            bandStrokeWidth = strokeW,
                            cap = StrokeCap.Butt,
                        )
                    }
                    startAngle += sweep
                }
            }
            Column(
                modifier = Modifier.widthIn(max = ringSize * 0.56f),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                ToneText(
                    text = formatCompactNumber(rawTotal),
                    color = colors.ink,
                    style = ToneTheme.typography.xl.tabularNums(),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                ToneText(
                    text = "总计",
                    color = colors.inkMuted,
                    style = ToneTheme.typography.xs,
                    maxLines = 1,
                )
            }
        }

        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1_5),
        ) {
            data.forEachIndexed { idx, pt ->
                val sliceColor = palette[idx % palette.size]
                val pct = max(pt.value, 0.0) / rawTotal
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    LegendSwatch(
                        label = pt.label,
                        color = sliceColor,
                        outline = needsLightOutline(sliceColor, colors, isDark),
                    )
                    ToneText(
                        text = "${formatCompactNumber(pt.value)} (${formatPercent(pct)})",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.xs.tabularNums(),
                    )
                }
            }
        }
    }
}

@Composable
private fun FunnelChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val stages = remember(data) { capFunnelStages(data, MAX_FUNNEL_STAGES) }
    val topValue = max(stages.maxOfOrNull { max(it.value, 0.0) } ?: 0.0, 0.0)
    if (topValue <= 0.0) {
        ChartEmptyState()
        return
    }
    val palette = categoricalPalette(colors)

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2),
    ) {
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height((stages.size * 38).coerceIn(110, MAX_FUNNEL_STAGES * 38).dp),
        ) {
            val rowGap = 6.dp.toPx()
            val rowH = ((size.height - rowGap * (stages.size - 1)) / stages.size).coerceAtLeast(14.dp.toPx())
            val centerX = size.width / 2f

            stages.forEachIndexed { idx, pt ->
                val topFrac = (max(pt.value, 0.0) / topValue).toFloat().coerceIn(0.16f, 1f)
                val nextVal = stages.getOrNull(idx + 1)?.value ?: (pt.value * 0.78)
                val botFrac = (max(nextVal, 0.0) / topValue).toFloat().coerceIn(0.14f, topFrac)
                val topHalf = (size.width * topFrac) / 2f
                val botHalf = (size.width * botFrac) / 2f
                val yTop = idx * (rowH + rowGap)
                val yBot = yTop + rowH

                val trapPath = Path().apply {
                    moveTo(centerX - topHalf, yTop)
                    lineTo(centerX + topHalf, yTop)
                    lineTo(centerX + botHalf, yBot)
                    lineTo(centerX - botHalf, yBot)
                    close()
                }
                val fill = palette[idx % palette.size]
                drawPath(path = trapPath, color = fill)
                if (needsLightOutline(fill, colors, isDark)) {
                    drawPath(
                        path = trapPath,
                        color = colors.borderControl,
                        style = Stroke(width = 1.dp.toPx()),
                    )
                }
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1)) {
            stages.forEachIndexed { idx, pt ->
                val fill = palette[idx % palette.size]
                val conv = max(pt.value, 0.0) / topValue
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    LegendSwatch(
                        label = pt.label,
                        color = fill,
                        outline = needsLightOutline(fill, colors, isDark),
                    )
                    ToneText(
                        text = "${formatCompactNumber(pt.value)} · ${formatPercent(conv)}",
                        color = colors.inkSecondary,
                        style = ToneTheme.typography.xs.tabularNums(),
                    )
                }
            }
        }
    }
}

@Composable
private fun HeatmapChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
) {
    var selectedIdx by remember(data) { mutableIntStateOf(data.lastIndex.coerceAtLeast(0)) }
    val selected = data.getOrNull(selectedIdx)
    val minVal = data.minOf { it.value }
    val maxVal = max(data.maxOf { it.value }, minVal + 1.0)
    val seqColors = sequentialPalette(colors)

    Column(verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2)) {
        if (selected != null) {
            SelectedDatumReadout(label = selected.label, value = formatCompactNumber(selected.value))
        }
        LazyRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1_5),
        ) {
            itemsIndexed(
                items = data,
                key = { idx, pt -> "${idx}_${pt.label}" },
            ) { idx, pt ->
                val norm = ((pt.value - minVal) / (maxVal - minVal)).coerceIn(0.0, 1.0)
                val bucket = (norm * seqColors.lastIndex).roundToInt().coerceIn(0, seqColors.lastIndex)
                val tileColor = seqColors[bucket]
                val isSelected = idx == selectedIdx
                Column(
                    modifier = Modifier
                        .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                        .clip(ToneTheme.shapes.sm)
                        .clickable { selectedIdx = idx }
                        .padding(ToneTheme.spacing.space1),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1),
                ) {
                    Box(
                        modifier = Modifier
                            .size(32.dp)
                            .clip(ToneTheme.shapes.sm)
                            .background(tileColor, ToneTheme.shapes.sm)
                            .border(
                                width = if (isSelected) 1.5.dp else 1.dp,
                                color = if (isSelected) colors.ink else colors.border,
                                shape = ToneTheme.shapes.sm,
                            ),
                    )
                    ToneText(
                        text = pt.label.takeLast(5),
                        color = colors.inkMuted,
                        style = ToneTheme.typography.xs.tabularNums(),
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

@Composable
private fun MatrixHeatmapChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
) {
    val rows = remember(data) { data.map { it.row ?: it.label.substringBefore("·").trim() }.distinct() }
    val cols = remember(data) { data.map { it.col ?: it.label.substringAfter("·", it.label).trim() }.distinct() }
    val cellMap = remember(data) {
        data.associateBy {
            (it.row ?: it.label.substringBefore("·").trim()) to
                (it.col ?: it.label.substringAfter("·", it.label).trim())
        }
    }
    val minVal = data.minOf { it.value }
    val maxVal = max(data.maxOf { it.value }, minVal + 1.0)
    val seqColors = sequentialPalette(colors)
    var selectedCell by remember(data) { mutableIntStateOf(0) }
    val activePoint = data.getOrNull(selectedCell)
    val headerRowHeight = 24.dp
    val cellHeight = 48.dp
    val cellGap = ToneTheme.spacing.space1_5

    Column(verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2)) {
        if (activePoint != null) {
            SelectedDatumReadout(label = activePoint.label, value = formatCompactNumber(activePoint.value))
        }
        // Pinned first column for row headers + horizontally scrollable value grid
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(cellGap),
        ) {
            Column(
                modifier = Modifier.width(72.dp),
                verticalArrangement = Arrangement.spacedBy(cellGap),
            ) {
                Spacer(modifier = Modifier.height(headerRowHeight))
                rows.forEach { rowName ->
                    Box(
                        modifier = Modifier
                            .width(72.dp)
                            .height(cellHeight),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        ToneText(
                            text = rowName,
                            color = colors.inkSecondary,
                            style = ToneTheme.typography.xs,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            Column(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(cellGap),
            ) {
                // Column headers
                Row(
                    modifier = Modifier.height(headerRowHeight),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(cellGap),
                ) {
                    cols.forEach { col ->
                        ToneText(
                            text = col,
                            color = colors.inkMuted,
                            style = ToneTheme.typography.xs,
                            modifier = Modifier.width(68.dp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center,
                        )
                    }
                }

                rows.forEachIndexed { rIdx, rowName ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(cellGap),
                    ) {
                        cols.forEachIndexed { cIdx, colName ->
                            val point = cellMap[rowName to colName]
                            val norm = if (point != null) {
                                ((point.value - minVal) / (maxVal - minVal)).coerceIn(0.0, 1.0)
                            } else {
                                0.0
                            }
                            val bucket = (norm * seqColors.lastIndex).roundToInt().coerceIn(0, seqColors.lastIndex)
                            val fill = if (point != null) seqColors[bucket] else colors.bgRecessed
                            val cellInk = ToneContrast.bestInkOn(fill)
                            val flatIdx = rIdx * cols.size + cIdx
                            Box(
                                modifier = Modifier
                                    .size(width = 68.dp, height = cellHeight)
                                    .clip(ToneTheme.shapes.sm)
                                    .background(fill, ToneTheme.shapes.sm)
                                    .border(1.dp, colors.border, ToneTheme.shapes.sm)
                                    .clickable {
                                        val found = data.indexOfFirst { it == point }
                                        selectedCell = if (found >= 0) found else flatIdx.coerceIn(0, data.lastIndex)
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                ToneText(
                                    text = point?.let { formatCompactNumber(it.value) } ?: "—",
                                    color = cellInk,
                                    style = ToneTheme.typography.xs.tabularNums(),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RadialGaugeChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val primary = data.first()
    val total = data.sumOf { max(it.value, 0.0) }
    val ratio = when {
        total > 0.0 && data.size >= 2 -> (max(primary.value, 0.0) / total).coerceIn(0.0, 1.0)
        primary.value <= 1.0 -> max(primary.value, 0.0).coerceIn(0.0, 1.0)
        else -> (primary.value / 100.0).coerceIn(0.0, 1.0)
    }
    val targetRatio = remember(data) { resolveRadialGaugeTargetRatio(data) }
    val gaugeColor = when {
        ratio >= 0.85 -> colors.chartDivNeg
        ratio >= 0.65 -> colors.chart6
        else -> colors.chartDivPos
    }
    val fontScale = LocalDensity.current.fontScale.coerceIn(1f, 1.45f)
    val gaugeSize = (168f * fontScale).dp

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2),
    ) {
        Box(
            modifier = Modifier.size(gaugeSize),
            contentAlignment = Alignment.Center,
        ) {
            Canvas(modifier = Modifier.matchParentSize()) {
                val strokeW = 14.dp.toPx()
                val inset = strokeW / 2f + 4.dp.toPx()
                val arcSize = Size(size.width - inset * 2, size.height - inset * 2)
                val topLeft = Offset(inset, inset)
                val startAngle = 135f
                val totalSweep = 270f
                val valueSweep = (totalSweep * ratio).toFloat()

                drawArc(
                    color = colors.chartDivMid,
                    startAngle = startAngle,
                    sweepAngle = totalSweep,
                    useCenter = false,
                    topLeft = topLeft,
                    size = arcSize,
                    style = Stroke(width = strokeW, cap = StrokeCap.Round),
                )
                drawArc(
                    color = gaugeColor,
                    startAngle = startAngle,
                    sweepAngle = valueSweep,
                    useCenter = false,
                    topLeft = topLeft,
                    size = arcSize,
                    style = Stroke(width = strokeW, cap = StrokeCap.Round),
                )
                if (needsLightOutline(gaugeColor, colors, isDark) && valueSweep > 0.5f) {
                    drawDualArcEdgeOutline(
                        color = colors.borderControl,
                        startAngle = startAngle,
                        sweepAngle = valueSweep,
                        centerInset = inset,
                        bandStrokeWidth = strokeW,
                        cap = StrokeCap.Round,
                    )
                }

                // Target threshold radial tick across the ring
                val targetAngleDeg = startAngle + totalSweep * targetRatio.toFloat()
                val targetAngleRad = targetAngleDeg * (PI / 180.0)
                val cx = size.width / 2f
                val cy = size.height / 2f
                val midR = (size.minDimension - inset * 2f) / 2f
                val innerR = midR - strokeW / 2f - 2.dp.toPx()
                val outerR = midR + strokeW / 2f + 2.dp.toPx()
                drawLine(
                    color = colors.ink,
                    start = Offset(
                        x = cx + (innerR * cos(targetAngleRad)).toFloat(),
                        y = cy + (innerR * sin(targetAngleRad)).toFloat(),
                    ),
                    end = Offset(
                        x = cx + (outerR * cos(targetAngleRad)).toFloat(),
                        y = cy + (outerR * sin(targetAngleRad)).toFloat(),
                    ),
                    strokeWidth = 2.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            }
            Column(
                modifier = Modifier.widthIn(max = gaugeSize * 0.58f),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                ToneText(
                    text = formatPercent(ratio),
                    color = colors.ink,
                    style = ToneTheme.typography.display2xl.tabularNums(),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                ToneText(
                    text = primary.label,
                    color = colors.inkMuted,
                    style = ToneTheme.typography.xs,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                ToneText(
                    text = "目标 ${formatPercent(targetRatio)}",
                    color = colors.inkFaint,
                    style = ToneTheme.typography.xs.tabularNums(),
                    maxLines = 1,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BreakdownBarChart(
    data: List<ToneIrChartPoint>,
    colors: ToneColorPalette,
    isDark: Boolean,
) {
    val rawTotal = remember(data) { data.sumOf { max(it.value, 0.0) } }
    if (rawTotal <= 0.0) {
        ChartEmptyState()
        return
    }
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val palette = categoricalPalette(colors)

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space3),
    ) {
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(12.dp),
        ) {
            val positiveIndices = data.indices.filter { data[it].value > 0.0 }
            if (positiveIndices.isEmpty()) return@Canvas
            val gapPx = 2.dp.toPx()
            val totalGap = gapPx * (positiveIndices.size - 1).coerceAtLeast(0)
            val usableW = (size.width - totalGap).coerceAtLeast(0f)
            val widths = computeBreakdownSegmentWidths(
                values = positiveIndices.map { data[it].value },
                usableWidth = usableW,
                minSegmentWidth = 4.dp.toPx(),
            )
            val barH = 10.dp.toPx()
            val topY = (size.height - barH) / 2f
            val pillCorner = CornerRadius(barH / 2f, barH / 2f)

            var cursor = 0f
            positiveIndices.forEachIndexed { segIdx, dataIdx ->
                val segW = widths[segIdx].coerceAtLeast(0f)
                val fill = palette[dataIdx % palette.size]
                val left = if (isRtl) (size.width - cursor - segW).coerceAtLeast(0f) else cursor
                val clampedW = min(segW, size.width - left).coerceAtLeast(0f)
                if (clampedW > 0f) {
                    drawRoundRect(
                        color = fill,
                        topLeft = Offset(left, topY),
                        size = Size(clampedW, barH),
                        cornerRadius = pillCorner,
                    )
                    if (needsLightOutline(fill, colors, isDark)) {
                        drawRoundRect(
                            color = colors.borderControl,
                            topLeft = Offset(left, topY),
                            size = Size(clampedW, barH),
                            cornerRadius = pillCorner,
                            style = Stroke(width = 1.dp.toPx()),
                        )
                    }
                }
                cursor += segW + gapPx
            }
        }

        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space4),
            verticalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1_5),
        ) {
            data.forEachIndexed { idx, pt ->
                val fill = palette[idx % palette.size]
                val pct = max(pt.value, 0.0) / rawTotal
                LegendSwatch(
                    label = "${pt.label} ${formatPercent(pct)}",
                    color = fill,
                    outline = needsLightOutline(fill, colors, isDark),
                    tabular = true,
                )
            }
        }
    }
}

/**
 * Draws thin outlines along BOTH outer and inner rims of a thick arc band so light-mode
 * `chart6` yellow arcs maintain >= 3:1 legibility without bisecting the band centerline.
 */
private fun DrawScope.drawDualArcEdgeOutline(
    color: Color,
    startAngle: Float,
    sweepAngle: Float,
    centerInset: Float,
    bandStrokeWidth: Float,
    cap: StrokeCap,
) {
    val outlineStroke = 1.dp.toPx()
    val halfBand = bandStrokeWidth / 2f
    val outerInset = (centerInset - halfBand + outlineStroke / 2f).coerceAtLeast(0f)
    val innerInset = centerInset + halfBand - outlineStroke / 2f
    val outerW = (size.width - outerInset * 2f).coerceAtLeast(1f)
    val outerH = (size.height - outerInset * 2f).coerceAtLeast(1f)
    val innerW = (size.width - innerInset * 2f).coerceAtLeast(1f)
    val innerH = (size.height - innerInset * 2f).coerceAtLeast(1f)

    drawArc(
        color = color,
        startAngle = startAngle,
        sweepAngle = sweepAngle,
        useCenter = false,
        topLeft = Offset(outerInset, outerInset),
        size = Size(outerW, outerH),
        style = Stroke(width = outlineStroke, cap = cap),
    )
    if (innerW > 2f && innerH > 2f) {
        drawArc(
            color = color,
            startAngle = startAngle,
            sweepAngle = sweepAngle,
            useCenter = false,
            topLeft = Offset(innerInset, innerInset),
            size = Size(innerW, innerH),
            style = Stroke(width = outlineStroke, cap = cap),
        )
    }
}

@Composable
private fun SelectedDatumReadout(
    label: String,
    value: String,
) {
    val colors = ToneTheme.colors
    Row(
        horizontalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ToneText(
            text = label,
            color = colors.inkMuted,
            style = ToneTheme.typography.xs,
        )
        ToneText(
            text = value,
            color = colors.ink,
            style = ToneTheme.typography.sm.tabularNums(),
        )
    }
}

@Composable
private fun AxisLabelsRow(labels: List<String>) {
    val colors = ToneTheme.colors
    val sampled = if (labels.size <= 5) {
        labels
    } else {
        listOf(labels.first(), labels[labels.size / 2], labels.last())
    }
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        sampled.forEach { label ->
            ToneText(
                text = label,
                color = colors.inkFaint,
                style = ToneTheme.typography.xs.tabularNums(),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun LegendSwatch(
    label: String,
    color: Color,
    outline: Boolean,
    tabular: Boolean = false,
) {
    val colors = ToneTheme.colors
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(ToneTheme.spacing.space1_5),
    ) {
        Box(
            modifier = Modifier
                .size(10.dp)
                .clip(ToneTheme.shapes.pill)
                .background(color, ToneTheme.shapes.pill)
                .then(
                    if (outline) {
                        Modifier.border(1.dp, colors.borderControl, ToneTheme.shapes.pill)
                    } else {
                        Modifier
                    },
                ),
        )
        ToneText(
            text = label,
            color = colors.inkSecondary,
            style = if (tabular) ToneTheme.typography.xs.tabularNums() else ToneTheme.typography.xs,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun categoricalPalette(colors: ToneColorPalette): List<Color> = listOf(
    colors.chart1,
    colors.chart2,
    colors.chart3,
    colors.chart4,
    colors.chart5,
    colors.chart6,
    colors.chart7,
    colors.chart8,
)

private fun sequentialPalette(colors: ToneColorPalette): List<Color> = listOf(
    colors.chartSeq1,
    colors.chartSeq2,
    colors.chartSeq3,
    colors.chartSeq4,
    colors.chartSeq5,
)

private fun needsLightOutline(
    color: Color,
    colors: ToneColorPalette,
    isDark: Boolean,
): Boolean = !isDark && color == colors.chart6

private fun formatCompactNumber(value: Double): String {
    if (!value.isFinite()) return "—"
    val absVal = abs(value)
    return when {
        absVal >= 1_000_000.0 -> String.format(Locale.US, "%.1fM", value / 1_000_000.0)
        absVal >= 10_000.0 -> String.format(Locale.US, "%.1fK", value / 1_000.0)
        value == value.toLong().toDouble() -> value.toLong().toString()
        else -> String.format(Locale.US, "%.1f", value)
    }
}

private fun formatPercent(ratio: Double): String {
    if (!ratio.isFinite()) return "0%"
    return String.format(Locale.US, "%.0f%%", (ratio * 100.0).coerceIn(0.0, 100.0))
}

private fun buildChartSemanticsSummary(
    title: String?,
    kind: ToneIrChartKind,
    data: List<ToneIrChartPoint>,
): String {
    val heading = title?.takeIf { it.isNotBlank() } ?: kind.wireName
    val maxPoint = data.maxByOrNull { it.value }
    val minPoint = data.minByOrNull { it.value }
    return buildString {
        append(heading)
        append("，共 ")
        append(data.size)
        append(" 项数据")
        if (maxPoint != null && minPoint != null) {
            append("，范围 ")
            append(formatCompactNumber(minPoint.value))
            append(" 至 ")
            append(formatCompactNumber(maxPoint.value))
        }
    }
}
