/**
 * ChatInlineChartCard — Native `<Plot>` renderer for fenced `chart` / `plot` Markdown blocks
 * inside chat messages, powered by NSH's built-in `nsh/base/plot` engine.
 */
import { type JSX, Text, View } from "nsh";
import { Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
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

const CHART_PALETTE = [
  "#2563eb",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
];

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
  const rows = () => props.spec.data;
  const kind = () => props.spec.type;

  return (
    <View
      testID={props.testID}
      style={G2}
      class="w-full rounded-md bg-tint-field p-3 gap-2"
    >
      <If when={Boolean(props.spec.title || props.spec.subtitle)}>
        <View class="gap-0.5">
          <If when={Boolean(props.spec.title)}>
            <Text class="text-sm font-medium text-foreground">{props.spec.title ?? ""}</Text>
          </If>
          <If when={Boolean(props.spec.subtitle)}>
            <Text class="text-xs text-ink-tertiary">{props.spec.subtitle ?? ""}</Text>
          </If>
        </View>
      </If>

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
            colorScale={{ type: "ordinal", range: CHART_PALETTE }}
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
              <Line y="value" dot={true} class="stroke-cobalt stroke-2" dotClass="w-2 h-2 rounded-full bg-cobalt" />
            </If>
            <If when={kind() === "area"}>
              <Area y1="value" class="fill-cobalt/20 stroke-cobalt stroke-2" />
            </If>
          </Plot>
        }
      >
        <View class="flex-row items-center gap-4">
          <Plot
            data={rows()}
            y="value"
            colorScale={{ type: "ordinal", range: CHART_PALETTE }}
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
            <Each of={rows()} key={(d, i) => `${d.label}-${i}`}>
              {(d, i) => (
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <View
                      style={{ backgroundColor: CHART_PALETTE[i() % CHART_PALETTE.length] }}
                      class="w-2.5 h-2.5 rounded-full shrink-0"
                    />
                    <Text class="text-xs text-foreground truncate">{d().label}</Text>
                  </View>
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums shrink-0">
                    {String(d().value)}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}
