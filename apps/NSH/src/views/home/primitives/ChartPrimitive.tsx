/**
 * ChartPrimitive — Native NSH v0.12 statistical chart renderer for Home Bento widgets (ADR-0004 T1 & T9).
 *
 * Supports `bar`, `line`, `area`, and `donut` with explicit plot height, band xScale
 * for bars, monochrome Tone UI 90/9/1 grayscale high contrast in light/dark/inverted modes,
 * interactive point-focus readout bar with `tabular-nums` exact value & share,
 * `formatCompactNumber` large-value formatting, and restrained empty states.
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { resolvedLocale, t } from "../../../lib/i18n";
import type { WidgetChartSeries, WidgetPrimitiveSpec } from "../../../lib/types";
import { MOTION } from "../../../ui";
import { formatCompactNumber } from "../formatters";

export interface ChartDataPoint {
  x: string;
  y: number;
}

export interface ChartFocusSummary {
  label: string;
  valueText: string;
  shareText: string | null;
  isFocused: boolean;
}

export function flattenChartSeries(series: WidgetChartSeries[]): ChartDataPoint[] {
  const first = series[0];
  if (!first || !Array.isArray(first.data)) return [];
  return first.data.map((pt) => ({ x: String(pt.x ?? ""), y: Number(pt.y) || 0 }));
}

export function truncateChartLabel(raw: string, totalPoints: number): string {
  const text = raw.trim();
  const limit = totalPoints >= 5 ? 4 : totalPoints >= 4 ? 5 : 7;
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(1, limit - 1))}…`;
}

export function formatChartValue(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return "0";
  if (locale) {
    return formatCompactNumber(value, locale);
  }
  const abs = Math.abs(value);
  if (abs >= 10_000) {
    return formatCompactNumber(value, "en");
  }
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1).replace(/\.0$/, "");
}

/**
 * Computes the single-line top readout summary for `bar` / `line` / `area` / `donut`.
 * When a point is focused, shows its exact compact value and percentage share;
 * otherwise silently shows the total (bar/donut) or latest value (line/area).
 */
export function computeChartFocusSummary(
  data: readonly ChartDataPoint[],
  chartType: "bar" | "line" | "area" | "donut",
  selectedIndex: number | null,
  locale?: string,
): ChartFocusSummary | null {
  if (data.length === 0) return null;
  const effectiveLocale = locale ?? resolvedLocale();
  const isZh = effectiveLocale.toLowerCase().startsWith("zh");
  const total = data.reduce((acc, pt) => acc + Math.max(0, pt.y), 0);

  if (selectedIndex !== null && selectedIndex >= 0 && selectedIndex < data.length) {
    const pt = data[selectedIndex];
    const sharePct = total > 0 ? Math.round((Math.max(0, pt.y) / total) * 100) : 0;
    return {
      label: pt.x,
      valueText: formatCompactNumber(pt.y, effectiveLocale),
      shareText: `${sharePct}%`,
      isFocused: true,
    };
  }

  if (chartType === "line" || chartType === "area") {
    const latest = data[data.length - 1];
    return {
      label: latest.x,
      valueText: formatCompactNumber(latest.y, effectiveLocale),
      shareText: null,
      isFocused: false,
    };
  }

  return {
    label: isZh ? "总计" : "Total",
    valueText: formatCompactNumber(total, effectiveLocale),
    shareText: null,
    isFocused: false,
  };
}

const DONUT_SLICE_CLASSES = [
  "fill-foreground",
  "fill-foreground/75",
  "fill-foreground/55",
  "fill-foreground/35",
  "fill-foreground/20",
] as const;

const DONUT_SWATCH_CLASSES = [
  "bg-foreground",
  "bg-foreground/75",
  "bg-foreground/55",
  "bg-foreground/35",
  "bg-foreground/20",
] as const;

const DONUT_SLICE_INVERTED_CLASSES = [
  "fill-background",
  "fill-background/75",
  "fill-background/55",
  "fill-background/35",
  "fill-background/20",
] as const;

const DONUT_SWATCH_INVERTED_CLASSES = [
  "bg-background",
  "bg-background/75",
  "bg-background/55",
  "bg-background/35",
  "bg-background/20",
] as const;

export interface ChartPrimitiveProps {
  spec: Extract<WidgetPrimitiveSpec, { kind: "chart" }>;
  inverted?: boolean;
  compact?: boolean;
}

export function ChartPrimitive(props: ChartPrimitiveProps): JSX.Element {
  const selectedIndex = signal<number | null>(null);
  const toggleFocus = (idx: number) => {
    selectedIndex.set(selectedIndex() === idx ? null : idx);
  };

  const data = computed<ChartDataPoint[]>(() => flattenChartSeries(props.spec.series));
  const count = () => data().length;
  const maxVal = () => data().reduce((acc, pt) => Math.max(acc, pt.y), 0);
  const yDomainMax = () => (maxVal() > 0 ? Math.ceil(maxVal() * 1.2) : 10);
  const totalSum = () => data().reduce((acc, pt) => acc + Math.max(0, pt.y), 0);
  const legendItems = () => data().slice(0, 4);
  const chipItems = () => data().slice(0, 6);

  const focusSummary = computed<ChartFocusSummary | null>(() =>
    computeChartFocusSummary(data(), props.spec.chart_type, selectedIndex(), resolvedLocale()),
  );

  const plotHeightClass = () => (props.compact ? "h-[86px]" : "h-[104px]");
  const donutHeightClass = () => (props.compact ? "h-[96px]" : "h-[116px]");
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/85" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const gridClass = () => (props.inverted ? "stroke-background/20" : "stroke-border/60");
  const axisLabelClass = () =>
    props.inverted
      ? "text-[10px] text-background/80"
      : "text-[10px] text-ink-secondary";
  const barFillClass = () => (props.inverted ? "fill-background" : "fill-foreground");
  const barLabelClass = () =>
    props.inverted
      ? "text-[10px] font-medium tabular-nums text-background/85"
      : "text-[10px] font-medium tabular-nums text-ink-secondary";
  const lineClass = () =>
    props.inverted
      ? "stroke-background fill-background"
      : "stroke-foreground fill-foreground";
  const areaClass = () =>
    props.inverted
      ? "fill-background/20 stroke-background"
      : "fill-foreground/15 stroke-foreground";
  const chipIdleClass = () =>
    props.inverted
      ? "bg-background/12 hover:bg-background/20"
      : "bg-tint-group hover:bg-tint-field";
  const chipActiveClass = () =>
    props.inverted ? "bg-background" : "bg-foreground";
  const chipActiveText = () =>
    props.inverted ? "text-foreground" : "text-background";
  const legendHoverClass = () =>
    props.inverted ? "hover:bg-background/15" : "hover:bg-tint-field";
  const legendActiveClass = () =>
    props.inverted ? "bg-background/20" : "bg-tint-strong";

  const centerValueText = () => {
    const idx = selectedIndex();
    const list = data();
    if (idx !== null && idx >= 0 && idx < list.length) {
      return formatCompactNumber(list[idx].y, resolvedLocale());
    }
    return formatCompactNumber(totalSum(), resolvedLocale());
  };

  return (
    <View
      class="flex-1 min-h-[112px] w-full justify-between overflow-hidden gap-1"
      testID="primitive-chart"
      accessibilityValue={{ text: String(count()) }}
    >
      <If
        when={count() > 0}
        else={
          <View
            class="flex-1 w-full items-center justify-center px-3"
            testID="primitive-chart-empty"
          >
            <Text class={`text-xs text-center ${mutedText()}`}>
              {props.spec.empty_text ?? t("widget.chart.empty")}
            </Text>
          </View>
        }
      >
        {/* Single-line right-aligned focus readout bar */}
        <If when={Boolean(focusSummary())}>
          <View
            class="flex-row items-center justify-end gap-1.5 px-0.5 h-[16px] shrink-0"
            testID="chart-focus-readout"
          >
            <Text
              style={{ numberOfLines: 1 }}
              class={`text-[11px] line-clamp-1 truncate ${
                focusSummary()?.isFocused ? secondaryText() : mutedText()
              }`}
            >
              {focusSummary()?.label ?? ""}
            </Text>
            <Text
              class={`text-[11px] font-semibold tabular-nums shrink-0 ${
                focusSummary()?.isFocused ? primaryText() : secondaryText()
              }`}
            >
              {focusSummary()?.valueText ?? ""}
            </Text>
            <If when={Boolean(focusSummary()?.shareText)}>
              <Text class={`text-[10px] font-medium tabular-nums shrink-0 ${mutedText()}`}>
                {focusSummary()?.shareText ?? ""}
              </Text>
            </If>
          </View>
        </If>

        <If
          when={props.spec.chart_type === "donut"}
          else={
            <View class="flex-1 min-h-0 justify-between gap-1 overflow-hidden">
              <View
                class={`w-full ${plotHeightClass()} overflow-hidden`}
                testID="primitive-chart-plot"
                accessibilityValue={{ text: String(count()) }}
              >
                <If when={props.spec.chart_type === "bar"}>
                  <Plot
                    data={data()}
                    x="x"
                    y={(d) => d.y}
                    xScale={{
                      type: "band",
                      paddingInner: 0.32,
                      paddingOuter: 0.16,
                    }}
                    yScale={{ type: "linear", domain: [0, yDomainMax()] }}
                    class={`w-full ${plotHeightClass()}`}
                  >
                    <Grid ticks={3} class={gridClass()} />
                    <PlotAxis
                      placement="bottom"
                      format={(v) => truncateChartLabel(String(v), count())}
                      class={axisLabelClass()}
                    />
                    <Bar
                      value={(d) => d.y}
                      class={barFillClass()}
                      cornerRadii={{ topLeft: 4, topRight: 4, bottomLeft: 0, bottomRight: 0 }}
                      label={(d) => formatCompactNumber(d.y, resolvedLocale())}
                      labelClass={barLabelClass()}
                    />
                  </Plot>
                </If>

                <If when={props.spec.chart_type === "line"}>
                  <Plot
                    data={data()}
                    x={(_, i) => i}
                    y={(d) => d.y}
                    yScale={{ type: "linear", domain: [0, yDomainMax()] }}
                    class={`w-full ${plotHeightClass()}`}
                  >
                    <Grid ticks={3} class={gridClass()} />
                    <PlotAxis
                      placement="bottom"
                      tickValues={data().map((_, idx) => idx)}
                      format={(_, idx) => truncateChartLabel(data()[idx]?.x ?? "", count())}
                      class={axisLabelClass()}
                    />
                    <Line y={(d) => d.y} curve="natural" dot={true} class={lineClass()} />
                  </Plot>
                </If>

                <If when={props.spec.chart_type === "area"}>
                  <Plot
                    data={data()}
                    x={(_, i) => i}
                    y={(d) => d.y}
                    yScale={{ type: "linear", domain: [0, yDomainMax()] }}
                    class={`w-full ${plotHeightClass()}`}
                  >
                    <Grid ticks={3} class={gridClass()} />
                    <PlotAxis
                      placement="bottom"
                      tickValues={data().map((_, idx) => idx)}
                      format={(_, idx) => truncateChartLabel(data()[idx]?.x ?? "", count())}
                      class={axisLabelClass()}
                    />
                    <Area y1={(d) => d.y} curve="natural" class={areaClass()} />
                    <Line y={(d) => d.y} curve="natural" class={lineClass()} />
                  </Plot>
                </If>
              </View>

              {/* Compact clickable point-focus label chips */}
              <View
                class="flex-row items-center gap-1 overflow-hidden shrink-0"
                testID="chart-focus-chips"
              >
                <Each of={chipItems()} key={(pt, idx) => `${pt.x}-${idx}`}>
                  {(pt, idx) => {
                    const active = () => selectedIndex() === idx();
                    return (
                      <Button
                        testID={`chart-chip-${idx()}`}
                        style={MOTION.press}
                        class={`px-1.5 py-0.5 rounded-[6px] shrink-0 ${
                          active() ? chipActiveClass() : chipIdleClass()
                        }`}
                        onPress={() => toggleFocus(idx())}
                      >
                        <Text
                          class={`text-[10px] font-medium leading-none ${
                            active() ? chipActiveText() : secondaryText()
                          }`}
                        >
                          {truncateChartLabel(pt().x, count())}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </View>
          }
        >
          {/* Donut Chart: Monochrome Grayscale Slices + Center Total/Focus + Clickable Legend */}
          <View
            class={`w-full ${donutHeightClass()} flex-row items-center gap-3 overflow-hidden`}
            testID="primitive-chart-plot"
            accessibilityValue={{ text: String(count()) }}
          >
            <View
              class={`${props.compact ? "w-[92px] h-[92px]" : "w-[108px] h-[108px]"} relative items-center justify-center shrink-0`}
            >
              <Plot
                data={data()}
                x={(_, i) => i}
                y={(d) => d.y}
                class={props.compact ? "w-[92px] h-[92px]" : "w-[108px] h-[108px]"}
              >
                <Pie
                  value={(d) => Math.max(0, d.y)}
                  innerRadius={0.62}
                  outerRadius={0.94}
                  padAngle={0.03}
                  cornerRadius={3}
                  sliceClass={(_, idx) =>
                    props.inverted
                      ? DONUT_SLICE_INVERTED_CLASSES[idx % DONUT_SLICE_INVERTED_CLASSES.length]
                      : DONUT_SLICE_CLASSES[idx % DONUT_SLICE_CLASSES.length]
                  }
                />
              </Plot>
              <View class="absolute inset-0 items-center justify-center pointer-events-none">
                <Text class={`text-sm font-semibold tabular-nums ${primaryText()}`}>
                  {centerValueText()}
                </Text>
              </View>
            </View>

            <View class="flex-1 min-w-0 gap-1 justify-center">
              <Each of={legendItems()} key={(pt, idx) => `${pt.x}-${idx}`}>
                {(pt, idx) => {
                  const active = () => selectedIndex() === idx();
                  return (
                    <Button
                      testID={`chart-legend-${idx()}`}
                      style={MOTION.press}
                      class={`flex-row items-center justify-between gap-1.5 min-w-0 px-1.5 py-0.5 rounded-[6px] ${
                        active() ? legendActiveClass() : legendHoverClass()
                      }`}
                      onPress={() => toggleFocus(idx())}
                    >
                      <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                        <View
                          class={`w-2 h-2 rounded-full shrink-0 ${
                            props.inverted
                              ? DONUT_SWATCH_INVERTED_CLASSES[
                                  idx() % DONUT_SWATCH_INVERTED_CLASSES.length
                                ]
                              : DONUT_SWATCH_CLASSES[idx() % DONUT_SWATCH_CLASSES.length]
                          }`}
                        />
                        <Text
                          style={{ numberOfLines: 1 }}
                          class={`text-[11px] line-clamp-1 truncate flex-1 ${
                            active() ? `font-semibold ${primaryText()}` : secondaryText()
                          }`}
                        >
                          {pt().x}
                        </Text>
                      </View>
                      <Text class={`text-[11px] font-medium tabular-nums shrink-0 ${primaryText()}`}>
                        {formatCompactNumber(pt().y, resolvedLocale())}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}
