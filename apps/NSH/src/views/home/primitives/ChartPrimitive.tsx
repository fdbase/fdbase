/**
 * ChartPrimitive — Native NSH v0.12 statistical chart renderer for Home Bento widgets (ADR-0004 T1 & T9).
 *
 * Supports `bar`, `line`, `area`, and `donut` with explicit plot height, band xScale
 * for bars, monochrome Tone UI 90/9/1 grayscale high contrast in both light & dark modes,
 * tabular-nums value labels, truncated non-overlapping X-axis labels, and restrained empty states.
 */
import { type JSX, Text, View } from "nsh";
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { t } from "../../../lib/i18n";
import type { WidgetChartSeries, WidgetPrimitiveSpec } from "../../../lib/types";

export interface ChartDataPoint {
  x: string;
  y: number;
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

export function formatChartValue(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 10_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1).replace(/\.0$/, "");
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
  const pts = () => flattenChartSeries(props.spec.series);
  const plotHeightClass = () => (props.compact ? "h-[112px]" : "h-[136px]");
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/80" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/70" : "text-ink-tertiary");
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

  const data = pts();
  const count = data.length;
  const maxVal = data.reduce((acc, pt) => Math.max(acc, pt.y), 0);
  const yDomainMax = maxVal > 0 ? Math.ceil(maxVal * 1.2) : 10;
  const totalSum = data.reduce((acc, pt) => acc + Math.max(0, pt.y), 0);
  const legendItems = data.slice(0, 4);

  return (
    <View
      class="flex-1 min-h-[112px] w-full justify-center overflow-hidden"
      testID="primitive-chart"
      accessibilityValue={{ text: String(count) }}
    >
      <If
        when={count > 0}
        else={
          <View
            class={`w-full ${plotHeightClass()} items-center justify-center px-3`}
            testID="primitive-chart-empty"
          >
            <Text class={`text-xs text-center ${mutedText()}`}>
              {props.spec.empty_text ?? t("widget.chart.empty")}
            </Text>
          </View>
        }
      >
        <If
          when={props.spec.chart_type === "donut"}
          else={
            <View
              class={`w-full ${plotHeightClass()} overflow-hidden`}
              testID="primitive-chart-plot"
              accessibilityValue={{ text: String(count) }}
            >
              <If when={props.spec.chart_type === "bar"}>
                <Plot
                  data={data}
                  x="x"
                  y={(d) => d.y}
                  xScale={{
                    type: "band",
                    paddingInner: 0.32,
                    paddingOuter: 0.16,
                  }}
                  yScale={{ type: "linear", domain: [0, yDomainMax] }}
                  class={`w-full ${plotHeightClass()}`}
                >
                  <Grid ticks={3} class={gridClass()} />
                  <PlotAxis
                    placement="bottom"
                    format={(v) => truncateChartLabel(String(v), count)}
                    class={axisLabelClass()}
                  />
                  <Bar
                    value={(d) => d.y}
                    class={barFillClass()}
                    cornerRadii={{ topLeft: 4, topRight: 4, bottomLeft: 0, bottomRight: 0 }}
                    label={(d) => formatChartValue(d.y)}
                    labelClass={barLabelClass()}
                  />
                </Plot>
              </If>

              <If when={props.spec.chart_type === "line"}>
                <Plot
                  data={data}
                  x={(_, i) => i}
                  y={(d) => d.y}
                  yScale={{ type: "linear", domain: [0, yDomainMax] }}
                  class={`w-full ${plotHeightClass()}`}
                >
                  <Grid ticks={3} class={gridClass()} />
                  <PlotAxis
                    placement="bottom"
                    tickValues={data.map((_, idx) => idx)}
                    format={(_, idx) => truncateChartLabel(data[idx]?.x ?? "", count)}
                    class={axisLabelClass()}
                  />
                  <Line y={(d) => d.y} curve="natural" dot={true} class={lineClass()} />
                </Plot>
              </If>

              <If when={props.spec.chart_type === "area"}>
                <Plot
                  data={data}
                  x={(_, i) => i}
                  y={(d) => d.y}
                  yScale={{ type: "linear", domain: [0, yDomainMax] }}
                  class={`w-full ${plotHeightClass()}`}
                >
                  <Grid ticks={3} class={gridClass()} />
                  <PlotAxis
                    placement="bottom"
                    tickValues={data.map((_, idx) => idx)}
                    format={(_, idx) => truncateChartLabel(data[idx]?.x ?? "", count)}
                    class={axisLabelClass()}
                  />
                  <Area y1={(d) => d.y} curve="natural" class={areaClass()} />
                  <Line y={(d) => d.y} curve="natural" class={lineClass()} />
                </Plot>
              </If>
            </View>
          }
        >
          {/* Donut Chart: Monochrome Grayscale Slices + Center Total + Compact Legend */}
          <View
            class={`w-full ${plotHeightClass()} flex-row items-center gap-3 overflow-hidden`}
            testID="primitive-chart-plot"
            accessibilityValue={{ text: String(count) }}
          >
            <View
              class={`${props.compact ? "w-[100px] h-[100px]" : "w-[116px] h-[116px]"} relative items-center justify-center shrink-0`}
            >
              <Plot
                data={data}
                x={(_, i) => i}
                y={(d) => d.y}
                class={props.compact ? "w-[100px] h-[100px]" : "w-[116px] h-[116px]"}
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
                  {formatChartValue(totalSum)}
                </Text>
              </View>
            </View>

            <View class="flex-1 min-w-0 gap-1.5 justify-center">
              <Each of={legendItems} key={(pt, idx) => `${pt.x}-${idx}`}>
                {(pt, idx) => (
                  <View class="flex-row items-center justify-between gap-1.5 min-w-0">
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <View
                        class={`w-2 h-2 rounded-full shrink-0 ${
                          props.inverted
                            ? DONUT_SWATCH_INVERTED_CLASSES[idx() % DONUT_SWATCH_INVERTED_CLASSES.length]
                            : DONUT_SWATCH_CLASSES[idx() % DONUT_SWATCH_CLASSES.length]
                        }`}
                      />
                      <Text
                        style={{ numberOfLines: 1 }}
                        class={`text-[11px] line-clamp-1 truncate flex-1 ${secondaryText()}`}
                      >
                        {pt().x}
                      </Text>
                    </View>
                    <Text class={`text-[11px] font-medium tabular-nums shrink-0 ${primaryText()}`}>
                      {formatChartValue(pt().y)}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </If>
    </View>
  );
}
