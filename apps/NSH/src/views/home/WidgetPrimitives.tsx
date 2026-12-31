/**
 * Native NSH v0.12 renderers for all 12 business-agnostic Widget Primitives (ADR-0004):
 * stat, stat_grid, countdown, progress, chart, calendar, list, checklist,
 * actions, markdown, split, tabs.
 *
 * Strictly obeys NSH TSX rules (no props destructuring, all text in <Text>,
 * reactive signals for local state, monochrome Tone UI surfaces).
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Calendar, Checkbox } from "nsh/base";
import { Arc, Area, Bar, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { t } from "../../lib/i18n";
import { navigate, quickCaptureOpen } from "../../lib/store";
import type {
  WidgetChartSeries,
  WidgetPrimitiveSpec,
} from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneIcon, type ToneIconName, ToneSegmented } from "../../ui";

const VALID_ICONS: ReadonlySet<string> = new Set<ToneIconName>([
  "home",
  "book-open",
  "table-2",
  "folder",
  "brain",
  "message-square",
  "settings",
  "chevron-left",
  "chevron-right",
  "chevron-down",
  "panel-left",
  "panel-right",
  "search",
  "plus",
  "bell",
  "laptop",
  "users",
  "x",
  "check",
  "sun",
  "moon",
  "terminal",
  "git-branch",
  "mic",
  "file-text",
  "blocks",
  "refresh-cw",
  "store",
  "more-horizontal",
  "calendar",
  "lock",
]);

export function resolveIconName(raw?: string, fallback: ToneIconName = "blocks"): ToneIconName {
  if (raw && VALID_ICONS.has(raw)) return raw as ToneIconName;
  return fallback;
}

export interface WidgetInteractionHandlers {
  onUri?: (uri: string) => void;
  onCommand?: (command: string) => void;
  onToggleChecklist?: (itemId: string, checked: boolean) => void;
}

/** Routes standard `fdb://` deep links or builtin widget commands to NSH views. */
export function dispatchWidgetAction(
  uri?: string,
  command?: string,
  handlers?: WidgetInteractionHandlers,
): void {
  if (command) {
    if (handlers?.onCommand) {
      handlers.onCommand(command);
      return;
    }
    if (command === "new_chat") {
      navigate("agent");
      return;
    }
    if (command === "new_bot") {
      navigate("bots", { openCreateBot: true });
      return;
    }
    if (command === "quick_capture") {
      quickCaptureOpen.set(true);
      return;
    }
  }
  if (!uri) return;
  if (handlers?.onUri) {
    handlers.onUri(uri);
    return;
  }
  const clean = uri
    .replace(/^fdb:\/\/[^/]+\//i, "")
    .replace(/^\/?spaces\/[^/]+\//i, "")
    .replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  const section = parts[0];
  const id = section === "kb" && parts[1] === "documents" ? parts[2] : parts[1];
  switch (section) {
    case "kb":
    case "pages":
    case "documents":
    case "workspace":
    case "calendar":
    case "meetings":
      navigate("pages", id ? { pageId: id } : {});
      break;
    case "tables":
    case "projects":
      navigate("tables", id ? { tableId: id } : {});
      break;
    case "files":
      navigate("files", id ? { fileId: id } : {});
      break;
    case "chat":
    case "agent":
    case "conversations":
      navigate("agent", id ? { conversationId: id } : {});
      break;
    case "memory":
      navigate("memory");
      break;
    case "bots":
      navigate("bots", id ? { botId: id } : {});
      break;
    case "plugins":
    case "workflows":
      navigate("plugins");
      break;
    case "settings":
    case "usage":
      navigate("settings");
      break;
    default:
      navigate("home");
      break;
  }
}

function formatCountdown(targetAt: string, unit: "days" | "hours" | "auto" = "auto"): {
  value: string;
  unitLabel: string;
} {
  const targetMs = Date.parse(targetAt);
  if (!Number.isFinite(targetMs)) {
    return { value: "0", unitLabel: t("widget.countdown.due") };
  }
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) {
    return { value: "0", unitLabel: t("widget.countdown.due") };
  }
  const hours = Math.ceil(diffMs / (60 * 60 * 1000));
  const days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
  if (unit === "hours" || (unit === "auto" && hours < 48)) {
    return { value: String(hours), unitLabel: t("widget.countdown.hoursLeft") };
  }
  return { value: String(days), unitLabel: t("widget.countdown.daysLeft") };
}

function flattenSeries(series: WidgetChartSeries[]): { x: string; y: number }[] {
  const first = series[0];
  if (!first || !Array.isArray(first.data)) return [];
  return first.data.map((pt) => ({ x: String(pt.x), y: Number(pt.y) || 0 }));
}

export interface WidgetPrimitiveRendererProps {
  spec: WidgetPrimitiveSpec;
  inverted?: boolean;
  handlers?: WidgetInteractionHandlers;
}

export function WidgetPrimitiveRenderer(props: WidgetPrimitiveRendererProps): JSX.Element {
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const mutedText = () => (props.inverted ? "text-background/70" : "text-ink-tertiary");
  const subtleBg = () => (props.inverted ? "bg-background/10" : "bg-tint-group");
  const hoverRow = () =>
    props.inverted
      ? "hover:bg-background/15 active:bg-background/20"
      : "hover:bg-tint-field active:bg-tint-strong";

  const renderInner = (spec: WidgetPrimitiveSpec): JSX.Element => {
    switch (spec.kind) {
      case "stat": {
        const sparkData = (spec.sparkline ?? []).map((v, idx) => ({ x: String(idx), y: v }));
        const deltaToneClass =
          spec.delta_tone === "up"
            ? "text-added"
            : spec.delta_tone === "down"
              ? "text-destructive"
              : mutedText();
        return (
          <View class="flex-1 justify-between gap-2" testID="primitive-stat">
            <View class="gap-1">
              <View class="flex-row items-baseline gap-1.5">
                <Text class={`text-3xl font-semibold tabular-nums ${primaryText()}`}>
                  {spec.value}
                </Text>
                <If when={Boolean(spec.unit)}>
                  <Text class={`text-sm font-medium ${mutedText()}`}>{spec.unit ?? ""}</Text>
                </If>
              </View>
              <If when={Boolean(spec.label)}>
                <Text class={`text-xs ${mutedText()}`}>{spec.label ?? ""}</Text>
              </If>
            </View>
            <If when={sparkData.length >= 2}>
              <View class="h-[40px] w-full">
                <Plot data={sparkData} x={(_, i) => i} y={(d) => d.y}>
                  <Line y={(d) => d.y} curve="natural" />
                </Plot>
              </View>
            </If>
            <View class="flex-row items-center justify-between gap-2">
              <If when={Boolean(spec.delta)}>
                <Text class={`text-xs font-medium tabular-nums ${deltaToneClass}`}>
                  {spec.delta ?? ""}
                </Text>
              </If>
              <If when={Boolean(spec.hint)}>
                <Text class={`text-xs truncate ${mutedText()}`}>{spec.hint ?? ""}</Text>
              </If>
            </View>
          </View>
        );
      }

      case "stat_grid": {
        return (
          <View class="flex-row flex-wrap gap-2 flex-1" testID="primitive-stat-grid">
            <Each of={spec.items} key={(item, idx) => `${item.label}-${idx}`}>
              {(item) => (
                <Button
                  style={{ ...G2, ...MOTION.press }}
                  class={`flex-1 min-w-[92px] rounded-[12px] px-3 py-2.5 gap-1 ${subtleBg()} ${hoverRow()}`}
                  onPress={() => dispatchWidgetAction(item().uri, undefined, props.handlers)}
                >
                  <Text class={`text-xs truncate ${mutedText()}`}>{item().label}</Text>
                  <View class="flex-row items-baseline gap-1.5">
                    <Text class={`text-xl font-semibold tabular-nums ${primaryText()}`}>
                      {item().value}
                    </Text>
                    <If when={Boolean(item().delta)}>
                      <Text class="text-[11px] text-added tabular-nums">
                        {item().delta ?? ""}
                      </Text>
                    </If>
                  </View>
                </Button>
              )}
            </Each>
          </View>
        );
      }

      case "countdown": {
        const info = formatCountdown(spec.target_at, spec.unit ?? "auto");
        return (
          <View class="flex-1 justify-between gap-2" testID="primitive-countdown">
            <Text class={`text-xs ${mutedText()}`}>{spec.label}</Text>
            <View class="flex-row items-baseline gap-1.5">
              <Text class={`text-4xl font-semibold tabular-nums ${primaryText()}`}>
                {info.value}
              </Text>
              <Text class={`text-sm font-medium ${mutedText()}`}>{info.unitLabel}</Text>
            </View>
            <If when={Boolean(spec.sublabel)}>
              <Text class={`text-xs truncate ${mutedText()}`}>{spec.sublabel ?? ""}</Text>
            </If>
          </View>
        );
      }

      case "progress": {
        const pct =
          spec.total > 0
            ? Math.max(0, Math.min(100, Math.round((spec.current / spec.total) * 100)))
            : 0;
        const ringEndAngle = -Math.PI / 2 + (pct / 100) * Math.PI * 2;
        return (
          <View class="flex-1 min-h-0 justify-between gap-2 overflow-hidden" testID="primitive-progress">
            <View class="flex-row items-center justify-between gap-2 min-w-0">
              <Text class={`text-xs truncate flex-1 ${mutedText()}`}>{spec.label}</Text>
              <Text class={`text-xs font-semibold tabular-nums ${primaryText()}`}>{pct}%</Text>
            </View>
            <If
              when={spec.variant === "ring"}
              else={
                <View class={`h-[8px] w-full rounded-full overflow-hidden ${subtleBg()}`}>
                  <View
                    style={{ width: `${pct}%` }}
                    class={`h-full rounded-full ${props.inverted ? "bg-background" : "bg-foreground"}`}
                  />
                </View>
              }
            >
              <View class="h-[68px] w-full items-center justify-center overflow-hidden">
                <Plot data={[{ x: 0, y: pct }]} x={(d) => d.x} y={(d) => d.y}>
                  <Arc
                    startAngle={-Math.PI / 2}
                    endAngle={ringEndAngle}
                    innerRadius={0.68}
                    outerRadius={0.95}
                    cornerRadius={4}
                  />
                </Plot>
              </View>
            </If>
            <Text class={`text-xs tabular-nums truncate ${mutedText()}`}>
              {spec.caption ?? `${spec.current} / ${spec.total}${spec.unit ? ` ${spec.unit}` : ""}`}
            </Text>
          </View>
        );
      }

      case "chart": {
        const pts = flattenSeries(spec.series);
        return (
          <View class="flex-1 min-h-[96px] justify-center overflow-hidden" testID="primitive-chart">
            <If
              when={pts.length > 0}
              else={
                <Text class={`text-xs text-center ${mutedText()}`}>
                  {spec.empty_text ?? t("widget.chart.empty")}
                </Text>
              }
            >
              <View class="flex-1 min-h-[92px] w-full overflow-hidden">
                <Plot data={pts} x={(_, i) => i} y={(d) => d.y}>
                  <If when={spec.chart_type !== "donut"}>
                    <Grid ticks={3} />
                    <PlotAxis placement="bottom" />
                  </If>
                  <If when={spec.chart_type === "bar"}>
                    <Bar value={(d) => d.y} cornerRadii={{ topLeft: 4, topRight: 4, bottomLeft: 0, bottomRight: 0 }} />
                  </If>
                  <If when={spec.chart_type === "line"}>
                    <Line y={(d) => d.y} curve="natural" dot={true} />
                  </If>
                  <If when={spec.chart_type === "area"}>
                    <Area y1={(d) => d.y} curve="natural" />
                  </If>
                  <If when={spec.chart_type === "donut"}>
                    <Pie
                      value={(d) => d.y}
                      innerRadius={0.58}
                      outerRadius={0.92}
                      padAngle={0.03}
                      cornerRadius={4}
                    />
                  </If>
                </Plot>
              </View>
            </If>
          </View>
        );
      }

      case "calendar": {
        return <CalendarPrimitive spec={spec} inverted={props.inverted} handlers={props.handlers} />;
      }

      case "list": {
        const visible = spec.max_items ? spec.items.slice(0, spec.max_items) : spec.items;
        return (
          <View class="flex-1 gap-0.5" testID="primitive-list">
            <If
              when={visible.length > 0}
              else={
                <View class="flex-1 items-center justify-center py-3">
                  <Text class={`text-xs ${mutedText()}`}>
                    {spec.empty_text ?? t("widget.list.empty")}
                  </Text>
                </View>
              }
            >
              <Scroll class="flex-1" contentClass="gap-0.5">
                <Each of={visible} key={(item, idx) => item.id ?? `${item.title}-${idx}`}>
                  {(item) => (
                    <Button
                      testID={item().id}
                      style={MOTION.press}
                      class={`flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[10px] ${hoverRow()}`}
                      onPress={() => dispatchWidgetAction(item().uri, undefined, props.handlers)}
                    >
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <If when={Boolean(item().icon)}>
                          <ToneIcon name={resolveIconName(item().icon, "file-text")} size={14} />
                        </If>
                        <View class="flex-1 min-w-0">
                          <Text class={`text-sm truncate ${primaryText()}`}>{item().title}</Text>
                          <If when={Boolean(item().subtitle)}>
                            <Text class={`text-xs truncate ${mutedText()}`}>
                              {item().subtitle ?? ""}
                            </Text>
                          </If>
                        </View>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <If when={Boolean(item().badge)}>
                          <ToneBadge
                            label={item().badge?.label ?? ""}
                            tone={item().badge?.tone ?? "neutral"}
                          />
                        </If>
                        <If when={Boolean(item().meta)}>
                          <Text class={`text-xs tabular-nums ${mutedText()}`}>
                            {item().meta ?? ""}
                          </Text>
                        </If>
                      </View>
                    </Button>
                  )}
                </Each>
              </Scroll>
            </If>
          </View>
        );
      }

      case "checklist": {
        return (
          <View class="flex-1 gap-1" testID="primitive-checklist">
            <If
              when={spec.items.length > 0}
              else={
                <View class="flex-1 items-center justify-center py-3">
                  <Text class={`text-xs ${mutedText()}`}>
                    {spec.empty_text ?? t("widget.checklist.empty")}
                  </Text>
                </View>
              }
            >
              <Scroll class="flex-1" contentClass="gap-1">
                <Each of={spec.items} key={(item) => item.id}>
                  {(item) => (
                    <View class="flex-row items-center gap-2 px-1.5 py-1 rounded-[8px]">
                      <Checkbox
                        testID={`checklist-item-${item().id}`}
                        checked={item().checked}
                        onChange={(e) =>
                          props.handlers?.onToggleChecklist?.(item().id, e.checked)
                        }
                        indicatorClass="w-4 h-4 rounded-[5px] border border-border items-center justify-center"
                      />
                      <Text
                        class={`text-sm flex-1 truncate ${
                          item().checked ? `line-through ${mutedText()}` : primaryText()
                        }`}
                      >
                        {item().label}
                      </Text>
                      <If when={Boolean(item().meta)}>
                        <Text class={`text-xs tabular-nums ${mutedText()}`}>
                          {item().meta ?? ""}
                        </Text>
                      </If>
                    </View>
                  )}
                </Each>
              </Scroll>
            </If>
          </View>
        );
      }

      case "actions": {
        return (
          <View class="flex-row flex-wrap gap-2 flex-1 content-start" testID="primitive-actions">
            <Each of={spec.items} key={(item, idx) => `${item.label}-${idx}`}>
              {(item) => (
                <Button
                  testID={item().command ? `widget-action-${item().command}` : undefined}
                  style={{ ...G2, ...MOTION.press }}
                  class={`flex-1 min-w-[96px] flex-row items-center gap-2 px-2.5 py-2 rounded-[12px] ${subtleBg()} ${hoverRow()}`}
                  onPress={() =>
                    dispatchWidgetAction(item().uri, item().command, props.handlers)
                  }
                >
                  <ToneIcon name={resolveIconName(item().icon, "plus")} size={14} />
                  <Text class={`text-xs font-medium truncate flex-1 ${primaryText()}`}>
                    {item().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        );
      }

      case "markdown": {
        const lines = spec.content.split(/\r?\n/).filter((l) => l.trim().length > 0);
        return (
          <Scroll class="flex-1" contentClass="gap-1.5" testID="primitive-markdown">
            <Each of={lines} key={(_, idx) => `md-${idx}`}>
              {(line) => {
                const raw = line().trim();
                const isHeading = raw.startsWith("#");
                const cleaned = raw.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "• ");
                return (
                  <Text
                    class={
                      isHeading
                        ? `text-sm font-semibold ${primaryText()}`
                        : `text-xs leading-relaxed ${mutedText()}`
                    }
                  >
                    {cleaned}
                  </Text>
                );
              }}
            </Each>
          </Scroll>
        );
      }

      case "split": {
        const leftWeight = Math.max(0.25, Math.min(0.75, spec.ratio ?? 0.5));
        const rightWeight = 1 - leftWeight;
        return (
          <View class="flex-1 flex-row gap-3 min-h-0 overflow-hidden" testID="primitive-split">
            <View style={{ flex: leftWeight }} class="min-w-0 min-h-0 overflow-hidden">
              <WidgetPrimitiveRenderer
                spec={spec.left}
                inverted={props.inverted}
                handlers={props.handlers}
              />
            </View>
            <View class={`w-[1px] ${props.inverted ? "bg-background/15" : "bg-border/60"}`} />
            <View style={{ flex: rightWeight }} class="min-w-0 min-h-0 overflow-hidden">
              <WidgetPrimitiveRenderer
                spec={spec.right}
                inverted={props.inverted}
                handlers={props.handlers}
              />
            </View>
          </View>
        );
      }

      case "tabs": {
        return <TabsPrimitive spec={spec} inverted={props.inverted} handlers={props.handlers} />;
      }
    }
  };

  return renderInner(props.spec);
}

function CalendarPrimitive(props: {
  spec: Extract<WidgetPrimitiveSpec, { kind: "calendar" }>;
  inverted?: boolean;
  handlers?: WidgetInteractionHandlers;
}): JSX.Element {
  const todayIso = new Date().toISOString().slice(0, 10);
  const initialIso = props.spec.selected_date || todayIso;
  const selected = signal<string>(initialIso);
  const eventDateCount = computed<number>(() => {
    const dates = new Set((props.spec.events ?? []).map((e) => e.date));
    return dates.size;
  });
  const dayEvents = computed(() => {
    const all = props.spec.events ?? [];
    const matching = all.filter((e) => e.date === selected());
    return matching.length > 0 ? matching : all.slice(0, 2);
  });

  const mutedText = () => (props.inverted ? "text-background/70" : "text-ink-tertiary");
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const pillBg = () => (props.inverted ? "bg-background/15" : "bg-tint-group");
  const dotColor = () => (props.inverted ? "bg-background" : "bg-foreground");

  return (
    <View class="flex-1 gap-1.5 min-h-0 overflow-hidden" testID="primitive-calendar">
      <View class="flex-row items-center justify-between gap-1.5">
        <View class={`flex-row items-center gap-1 px-1.5 py-0.5 rounded-[6px] ${pillBg()}`}>
          <View class={`w-1.5 h-1.5 rounded-full ${dotColor()}`} />
          <Text class={`text-[10px] font-medium tabular-nums ${primaryText()}`}>
            {selected() === todayIso ? `${t("widget.calendar.today")} · ${todayIso.slice(5)}` : selected()}
          </Text>
        </View>
        <If when={eventDateCount() > 0}>
          <View class="flex-row items-center gap-1" testID="calendar-event-markers">
            <View class={`w-1.5 h-1.5 rounded-full ${dotColor()}`} />
            <Text class={`text-[10px] tabular-nums ${mutedText()}`}>{eventDateCount()}</Text>
          </View>
        </If>
      </View>
      <Calendar
        value={selected()}
        onChange={(ev) => {
          if (typeof ev.value === "string") selected.set(ev.value);
        }}
        headerClass="flex-row items-center justify-between pb-0.5"
        bodyClass="gap-0.5"
        rowClass="flex-row justify-between"
        itemClass={`w-6 h-5 items-center justify-center rounded-[6px] text-[11px] tabular-nums ${primaryText()}`}
      />
      <If when={dayEvents().length > 0}>
        <View class="gap-0.5 pt-1 border-t border-border/40">
          <Each of={dayEvents().slice(0, 2)} key={(ev, idx) => `${ev.date}-${ev.title}-${idx}`}>
            {(ev) => (
              <Button
                class="flex-row items-center justify-between gap-1.5 px-1 py-0.5 rounded-[6px] hover:bg-tint-field"
                onPress={() => dispatchWidgetAction(ev().uri, undefined, props.handlers)}
              >
                <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                  <View class={`w-1.5 h-1.5 rounded-full ${dotColor()}`} />
                  <Text class={`text-[11px] truncate flex-1 ${primaryText()}`}>{ev().title}</Text>
                </View>
                <If when={Boolean(ev().time)}>
                  <Text class={`text-[10px] tabular-nums ${mutedText()}`}>{ev().time ?? ""}</Text>
                </If>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function TabsPrimitive(props: {
  spec: Extract<WidgetPrimitiveSpec, { kind: "tabs" }>;
  inverted?: boolean;
  handlers?: WidgetInteractionHandlers;
}): JSX.Element {
  const activeTab = signal<string>(
    props.spec.default_tab || props.spec.tabs[0]?.id || "",
  );
  const currentContent = computed<WidgetPrimitiveSpec | null>(() => {
    const found =
      props.spec.tabs.find((tab) => tab.id === activeTab()) ?? props.spec.tabs[0];
    return found ? found.content : null;
  });

  return (
    <View class="flex-1 gap-2 min-h-0 overflow-hidden" testID="primitive-tabs">
      <ToneSegmented
        value={activeTab}
        items={props.spec.tabs.map((tab) => ({ value: tab.id, label: tab.label }))}
        onChange={(v) => activeTab.set(v)}
      />
      <If when={Boolean(currentContent())}>
        <View class="flex-1 min-h-0 overflow-hidden">
          <WidgetPrimitiveRenderer
            spec={currentContent()!}
            inverted={props.inverted}
            handlers={props.handlers}
          />
        </View>
      </If>
    </View>
  );
}
