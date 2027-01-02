/**
 * ChatInlineChartCard — Native `<Plot>` renderer for fenced `chart` / `plot` Markdown blocks
 * inside chat messages, powered by NSH's built-in `nsh/base/plot` engine.
 *
 * Uses theme semantic tokens (`cobalt`, `added`, `warning`, `attention`, `destructive`,
 * `ink-secondary`) rather than hardcoded hex colors, and guards empty / non-positive pie specs.
 */
import { computed, type JSX, Text, token, View } from "nsh";
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { resolvedLocale } from "../../lib/i18n";
import { G2 } from "../agent/motionPresets";

export type ChatChartKind = "bar" | "line" | "area" | "pie";

export interface ChatChartDatum {
  label: string;
  value: number;
}

export interface ChatChartSpec {
  type: ChatChartKind;
  title?: string;
  subtitle?: string;
  data: ChatChartDatum[];
}

export const CHART_SEMANTIC_TOKENS = [
  "cobalt",
  "added",
  "warning",
  "attention",
  "destructive",
  "ink-secondary",
] as const;

type ChartSemanticToken = (typeof CHART_SEMANTIC_TOKENS)[number];

const CHART_LEGEND_BG_CLASSES: Record<ChartSemanticToken, string> = {
  cobalt: "bg-cobalt",
  added: "bg-added",
  warning: "bg-warning",
  attention: "bg-attention",
  destructive: "bg-destructive",
  "ink-secondary": "bg-ink-secondary",
};

const CHART_FALLBACK_TOKENS = [
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "foreground",
] as const;

/**
 * Resolves the active theme's chart color palette strictly from NSH design tokens
 * (zero hardcoded hex literals).
 */
export function resolveChartSemanticPalette(): string[] {
  return CHART_SEMANTIC_TOKENS.map((tok, idx) => {
    try {
      const resolved = token(tok);
      if (resolved && resolved.trim().length > 0) return resolved.trim();
    } catch {
      // ignore in headless pre-theme unit test environments
    }
    try {
      const fallback = token(CHART_FALLBACK_TOKENS[idx % CHART_FALLBACK_TOKENS.length]);
      if (fallback && fallback.trim().length > 0) return fallback.trim();
    } catch {
      // ignore in headless pre-theme unit test environments
    }
    return `var(--${tok})`;
  });
}

/**
 * Filters pie chart data down to strictly positive finite values.
 * Returns `[]` when the input is empty or all slices are `<= 0`.
 */
export function filterPositivePieData(rows: readonly ChatChartDatum[]): ChatChartDatum[] {
  return rows.filter((d) => Number.isFinite(d.value) && d.value > 0);
}

function isChartKind(raw: string): raw is ChatChartKind {
  return raw === "bar" || raw === "line" || raw === "area" || raw === "pie";
}

/**
 * Parses a structured JSON chart specification from a fenced `chart` / `plot` code block.
 * Returns `null` when the payload is incomplete (e.g. still streaming) or invalid.
 */
export function parseChatChartSpec(raw: string): ChatChartSpec | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const obj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const rawList = Array.isArray(parsed)
      ? parsed
      : Array.isArray(obj?.data)
        ? (obj.data as unknown[])
        : Array.isArray(obj?.series)
          ? (obj.series as unknown[])
          : [];
    if (rawList.length === 0) return null;

    const xKey = typeof obj?.xKey === "string" && obj.xKey ? obj.xKey : null;
    const yKey = typeof obj?.yKey === "string" && obj.yKey ? obj.yKey : null;

    const data: ChatChartDatum[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const row = rawList[i];
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      const rawLabel =
        (xKey ? rec[xKey] : undefined) ??
        rec.label ??
        rec.name ??
        rec.x ??
        rec.category ??
        String(i + 1);
      const rawValue =
        (yKey ? rec[yKey] : undefined) ?? rec.value ?? rec.y ?? rec.count ?? rec.amount;
      const num = typeof rawValue === "number" ? rawValue : Number(rawValue);
      if (!Number.isFinite(num)) continue;
      data.push({
        label: String(rawLabel),
        value: num,
      });
    }
    if (data.length === 0) return null;

    const rawType = typeof obj?.type === "string" ? obj.type.trim().toLowerCase() : "bar";
    const type: ChatChartKind = isChartKind(rawType) ? rawType : "bar";
    const title =
      typeof obj?.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
    const subtitle =
      typeof obj?.subtitle === "string" && obj.subtitle.trim() ? obj.subtitle.trim() : undefined;

    return { type, title, subtitle, data };
  } catch {
    return null;
  }
}

export interface ChatInlineChartCardProps {
  spec: ChatChartSpec;
  testID?: string;
}

export function ChatInlineChartCard(props: ChatInlineChartCardProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const rows = () => props.spec.data;
  const kind = () => props.spec.type;
  const positivePieRows = computed(() => filterPositivePieData(rows()));
  const palette = computed(() => resolveChartSemanticPalette());
  const emptyTestID = () => (props.testID ? `${props.testID}-empty` : "chat-chart-empty");

  return (
    <View
      testID={props.testID}
      style={G2}
      class="w-full rounded-md bg-tint-field p-3 gap-2"
    >
      <If when={Boolean(props.spec.title || props.spec.subtitle)}>
        <View class="gap-0.5">
          <If when={Boolean(props.spec.title)}>
            <Text class="text-base font-medium text-foreground">{props.spec.title ?? ""}</Text>
          </If>
          <If when={Boolean(props.spec.subtitle)}>
            <Text class="text-sm text-ink-tertiary">{props.spec.subtitle ?? ""}</Text>
          </If>
        </View>
      </If>

      <If
        when={rows().length > 0}
        else={
          <View testID={emptyTestID()} class="w-full py-6 items-center justify-center">
            <Text class="text-sm text-ink-tertiary">
              {isEn() ? "No chart data available" : "暂无可展示的图表数据"}
            </Text>
          </View>
        }
      >
        <If
          when={kind() === "pie"}
          else={
            <Plot
              data={rows()}
              y="value"
              xScale={
                kind() === "bar"
                  ? { type: "band", paddingInner: 0.28, paddingOuter: 0.16, maxBandWidth: 44 }
                  : { type: "point" }
              }
              colorScale={{ type: "ordinal", range: palette() }}
              class="w-full h-[200px]"
            >
              <Grid class="stroke-border/60" />
              <PlotAxis
                placement="bottom"
                format={(i: number) => rows()[Math.round(i)]?.label ?? ""}
                labelClass="text-xs text-ink-tertiary"
              />
              <PlotAxis placement="left" labelClass="text-xs text-ink-tertiary tabular-nums" />
              <If when={kind() === "bar"}>
                <Bar value="value" cornerRadii={{ topLeft: 4, topRight: 4 }} class="fill-cobalt" />
              </If>
              <If when={kind() === "line"}>
                <Line
                  y="value"
                  dot={true}
                  class="stroke-cobalt stroke-2"
                  dotClass="w-2 h-2 rounded-full bg-cobalt"
                />
              </If>
              <If when={kind() === "area"}>
                <Area y1="value" class="fill-cobalt/20 stroke-cobalt stroke-2" />
              </If>
            </Plot>
          }
        >
          <If
            when={positivePieRows().length > 0}
            else={
              <View
                testID={props.testID ? `${props.testID}-pie-empty` : "chat-chart-pie-empty"}
                class="w-full py-6 items-center justify-center"
              >
                <Text class="text-sm text-ink-tertiary">
                  {isEn()
                    ? "No positive values available for pie chart"
                    : "暂无大于 0 的有效数据，无法绘制饼图"}
                </Text>
              </View>
            }
          >
            <View class="flex-row items-center gap-4">
              <Plot
                data={positivePieRows()}
                y="value"
                colorScale={{ type: "ordinal", range: palette() }}
                class="w-[180px] h-[180px] shrink-0"
              >
                <Pie
                  value="value"
                  color="label"
                  innerRadius="48%"
                  outerRadius="92%"
                  cornerRadius={4}
                  padAngle={0.02}
                  hoverLift={4}
                  hoverDim={0.35}
                />
              </Plot>
              <View class="flex-1 min-w-0 gap-1.5">
                <Each of={positivePieRows()} key={(d, i) => `${d.label}-${i}`}>
                  {(d, i) => {
                    const bgClass = () =>
                      CHART_LEGEND_BG_CLASSES[
                        CHART_SEMANTIC_TOKENS[i() % CHART_SEMANTIC_TOKENS.length]
                      ];
                    return (
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2 min-w-0 flex-1">
                          <View class={`w-2.5 h-2.5 rounded-full shrink-0 ${bgClass()}`} />
                          <Text class="text-sm text-foreground truncate">{d().label}</Text>
                        </View>
                        <Text class="text-xs font-mono text-ink-secondary tabular-nums shrink-0">
                          {String(d().value)}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          </If>
        </If>
      </If>
    </View>
  );
}
