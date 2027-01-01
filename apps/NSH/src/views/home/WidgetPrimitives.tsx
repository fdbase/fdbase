/**
 * Native NSH v0.12 renderers for all 15 business-agnostic Widget Primitives (ADR-0004):
 * stat, stat_grid, countdown, progress, chart, calendar, list, checklist,
 * quick_input, mini_table, timeline, actions, markdown, split, tabs.
 *
 * Strictly obeys NSH TSX rules (no props destructuring, all text in <Text>,
 * reactive signals for local state, monochrome Tone UI surfaces).
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Arc, Line, Plot } from "nsh/base/plot";
import { t } from "../../lib/i18n";
import type { WidgetListItem, WidgetPrimitiveSpec } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneIcon, type ToneIconName, ToneSegmented } from "../../ui";
import { navigate, quickCaptureOpen } from "../../lib/store";
import { CalendarPrimitive, filterCalendarSplitItems } from "./primitives/CalendarPrimitive";
import { ChartPrimitive } from "./primitives/ChartPrimitive";
import { ChecklistPrimitive } from "./primitives/ChecklistPrimitive";
import {
  MiniTablePrimitive,
  QuickInputPrimitive,
  TimelinePrimitive,
} from "./primitives/ExtraPrimitives";

export {
  CalendarPrimitive,
  ChartPrimitive,
  ChecklistPrimitive,
  MiniTablePrimitive,
  QuickInputPrimitive,
  TimelinePrimitive,
};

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
  onToggleChecklist?: (itemId: string, checked: boolean, widgetId?: string) => void;
  onAddChecklistItem?: (label: string, widgetId?: string) => void;
  onQuickInputSubmit?: (value: string, command?: string, widgetId?: string) => void;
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
  const id =
    section === "kb" && parts[1] === "documents"
      ? parts[2]
      : section === "calendar" && (parts[1] === "event" || parts[1] === "events")
        ? parts[2]
        : parts[1];
  switch (section) {
    case "kb":
    case "pages":
    case "documents":
    case "workspace":
    case "meetings":
      navigate("pages", id ? { pageId: id } : {});
      break;
    case "calendar":
      navigate("calendar", id ? { eventId: id } : {});
      break;
    case "tables":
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
    case "workflows":
    case "workflow": {
      const runId = parts[1] === "runs" ? parts[2] : parts[1];
      navigate("workflows", runId ? { runId } : {});
      break;
    }
    case "plugins":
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

interface NormalizedProgressSegment {
  id: string;
  label: string;
  current: number;
  total: number;
}

function extractProgressSegments(
  spec: Extract<WidgetPrimitiveSpec, { kind: "progress" }>,
): NormalizedProgressSegment[] {
  const raw = (spec as { segments?: unknown }).segments;
  if (!Array.isArray(raw)) return [];
  const out: NormalizedProgressSegment[] = [];
  raw.forEach((entry, idx) => {
    if (typeof entry !== "object" || entry === null) return;
    const obj = entry as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    if (!label) return;
    const current = Number(obj.current ?? obj.value ?? 0) || 0;
    const total = Number(obj.total ?? obj.target ?? 0) || 0;
    out.push({
      id: typeof obj.id === "string" && obj.id ? obj.id : `seg-${idx}`,
      label,
      current,
      total,
    });
  });
  return out.slice(0, 3);
}

export interface WidgetPrimitiveRendererProps {
  spec: WidgetPrimitiveSpec;
  widgetId?: string;
  inverted?: boolean;
  compact?: boolean;
  handlers?: WidgetInteractionHandlers;
}

export function WidgetPrimitiveRenderer(props: WidgetPrimitiveRendererProps): JSX.Element {
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/85" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const subtleBg = () => (props.inverted ? "bg-background/12" : "bg-tint-group");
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
                  <Text class={`text-sm font-medium ${secondaryText()}`}>{spec.unit ?? ""}</Text>
                </If>
              </View>
              <If when={Boolean(spec.label)}>
                <Text class={`text-xs ${mutedText()}`}>{spec.label ?? ""}</Text>
              </If>
            </View>
            <If when={sparkData.length >= 2}>
              <View class="h-[40px] w-full">
                <Plot data={sparkData} x={(_, i) => i} y={(d) => d.y} class="w-full h-[40px]">
                  <Line
                    y={(d) => d.y}
                    curve="natural"
                    class={props.inverted ? "stroke-background" : "stroke-foreground"}
                  />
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
                  <Text
                    style={{ numberOfLines: 1 }}
                    class={`text-xs line-clamp-1 truncate ${mutedText()}`}
                  >
                    {item().label}
                  </Text>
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
          <View class="flex-1 justify-center gap-2 py-1" testID="primitive-countdown">
            <Text
              style={{ numberOfLines: 1 }}
              class={`text-xs font-medium line-clamp-1 truncate ${secondaryText()}`}
            >
              {spec.label}
            </Text>
            <View class="flex-row items-baseline gap-1.5">
              <Text class={`text-4xl font-semibold tabular-nums ${primaryText()}`}>
                {info.value}
              </Text>
              <Text class={`text-sm font-medium ${secondaryText()}`}>{info.unitLabel}</Text>
            </View>
            <If when={Boolean(spec.sublabel)}>
              <Text
                style={{ numberOfLines: 1 }}
                class={`text-xs line-clamp-1 truncate ${mutedText()}`}
              >
                {spec.sublabel ?? ""}
              </Text>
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
        const segments = extractProgressSegments(spec);
        return (
          <View class="flex-1 min-h-0 justify-between gap-2 overflow-hidden" testID="primitive-progress">
            <View class="gap-1.5">
              <View class="flex-row items-baseline justify-between gap-2 min-w-0">
                <Text class={`text-3xl font-semibold tabular-nums ${primaryText()}`}>{pct}%</Text>
                <Text
                  style={{ numberOfLines: 1 }}
                  class={`text-xs tabular-nums line-clamp-1 truncate ${mutedText()}`}
                >
                  {spec.caption ??
                    `${spec.current} / ${spec.total}${spec.unit ? ` ${spec.unit}` : ""}`}
                </Text>
              </View>
              <If
                when={spec.variant === "ring"}
                else={
                  <View class={`h-[6px] w-full rounded-full overflow-hidden ${subtleBg()}`}>
                    <View
                      style={{ width: `${pct}%` }}
                      class={`h-full rounded-full ${props.inverted ? "bg-background" : "bg-foreground"}`}
                    />
                  </View>
                }
              >
                <View class="h-[68px] w-full items-center justify-center overflow-hidden">
                  <Plot data={[{ x: 0, y: pct }]} x={(d) => d.x} y={(d) => d.y} class="w-[68px] h-[68px]">
                    <Arc
                      startAngle={-Math.PI / 2}
                      endAngle={ringEndAngle}
                      innerRadius={0.68}
                      outerRadius={0.95}
                      cornerRadius={4}
                      class={props.inverted ? "fill-background" : "fill-foreground"}
                    />
                  </Plot>
                </View>
              </If>
            </View>

            <If
              when={segments.length > 0}
              else={
                <Text
                  style={{ numberOfLines: 1 }}
                  class={`text-xs line-clamp-1 truncate ${mutedText()}`}
                >
                  {spec.label}
                </Text>
              }
            >
              <View class="gap-1 pt-0.5" testID="progress-segments">
                <Each of={segments} key={(seg) => seg.id}>
                  {(seg) => (
                    <View class="flex-row items-center justify-between gap-2 min-w-0">
                      <Text
                        style={{ numberOfLines: 1 }}
                        class={`text-xs line-clamp-1 truncate flex-1 ${secondaryText()}`}
                      >
                        {seg().label}
                      </Text>
                      <Text class={`text-xs font-medium tabular-nums shrink-0 ${primaryText()}`}>
                        {`${seg().current}/${seg().total}`}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        );
      }

      case "chart": {
        return (
          <ChartPrimitive
            spec={spec}
            inverted={props.inverted}
            compact={props.compact}
          />
        );
      }

      case "calendar": {
        return (
          <CalendarPrimitive
            spec={spec}
            inverted={props.inverted}
            onEventPress={(uri) => dispatchWidgetAction(uri, undefined, props.handlers)}
          />
        );
      }

      case "list": {
        const visible = spec.max_items ? spec.items.slice(0, spec.max_items) : spec.items;
        return (
          <ReactiveListPrimitive
            items={() => visible}
            emptyText={spec.empty_text}
            inverted={props.inverted}
            handlers={props.handlers}
          />
        );
      }

      case "checklist": {
        return (
          <ChecklistPrimitive
            spec={spec}
            widgetId={props.widgetId}
            inverted={props.inverted}
            onToggle={props.handlers?.onToggleChecklist}
            onAdd={props.handlers?.onAddChecklistItem}
            onOpenUri={(uri) => dispatchWidgetAction(uri, undefined, props.handlers)}
          />
        );
      }

      case "quick_input": {
        return (
          <QuickInputPrimitive
            spec={spec}
            widgetId={props.widgetId}
            inverted={props.inverted}
            onSubmit={(val, cmd, wid) => {
              if (props.handlers?.onQuickInputSubmit) {
                props.handlers.onQuickInputSubmit(val, cmd, wid);
                return;
              }
              if (cmd) {
                dispatchWidgetAction(undefined, cmd, props.handlers);
              }
            }}
          />
        );
      }

      case "mini_table": {
        return (
          <MiniTablePrimitive
            spec={spec}
            inverted={props.inverted}
            compact={props.compact}
          />
        );
      }

      case "timeline": {
        return (
          <TimelinePrimitive
            spec={spec}
            inverted={props.inverted}
            onNodePress={(uri) => dispatchWidgetAction(uri, undefined, props.handlers)}
          />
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
                  <Text
                    style={{ numberOfLines: 1 }}
                    class={`text-xs font-medium line-clamp-1 truncate flex-1 ${primaryText()}`}
                  >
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
        return (
          <SplitPrimitive
            spec={spec}
            widgetId={props.widgetId}
            inverted={props.inverted}
            handlers={props.handlers}
          />
        );
      }

      case "tabs": {
        return (
          <TabsPrimitive
            spec={spec}
            widgetId={props.widgetId}
            inverted={props.inverted}
            handlers={props.handlers}
          />
        );
      }
    }
  };

  return <View class="flex-1 min-h-0">{() => renderInner(props.spec)}</View>;
}

function ReactiveListPrimitive(props: {
  items: () => readonly WidgetListItem[];
  emptyText?: string;
  inverted?: boolean;
  handlers?: WidgetInteractionHandlers;
}): JSX.Element {
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const hoverRow = () =>
    props.inverted
      ? "hover:bg-background/15 active:bg-background/20"
      : "hover:bg-tint-field active:bg-tint-strong";

  return (
    <View class="flex-1 min-h-0 gap-0.5" testID="primitive-list">
      <If
        when={props.items().length > 0}
        else={
          <View class="flex-1 items-center justify-center py-3">
            <Text class={`text-xs ${mutedText()}`}>
              {props.emptyText ?? t("widget.list.empty")}
            </Text>
          </View>
        }
      >
        <Scroll class="flex-1" contentClass="gap-1">
          <Each of={props.items()} key={(item, idx) => item.id ?? `${item.title}-${idx}`}>
            {(item) => {
              const hasSubtitle = () => Boolean(item().subtitle);
              return (
                <Button
                  testID={item().id}
                  style={MOTION.press}
                  class={`flex-row items-start justify-between gap-2 px-2 py-1.5 rounded-[10px] ${hoverRow()}`}
                  onPress={() => dispatchWidgetAction(item().uri, undefined, props.handlers)}
                >
                  <View class="flex-row items-start gap-2 flex-1 min-w-0">
                    <If when={Boolean(item().icon)}>
                      <View class="pt-0.5 shrink-0">
                        <ToneIcon name={resolveIconName(item().icon, "file-text")} size={14} />
                      </View>
                    </If>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text
                        style={{ numberOfLines: hasSubtitle() ? 1 : 2 }}
                        class={
                          hasSubtitle()
                            ? `text-sm line-clamp-1 truncate ${primaryText()}`
                            : `text-sm line-clamp-2 leading-snug ${primaryText()}`
                        }
                      >
                        {item().title}
                      </Text>
                      <If when={hasSubtitle()}>
                        <Text
                          style={{ numberOfLines: 1 }}
                          class={`text-xs line-clamp-1 truncate ${mutedText()}`}
                        >
                          {item().subtitle ?? ""}
                        </Text>
                      </If>
                    </View>
                  </View>
                  <View class="flex-row items-center gap-1.5 shrink-0 pt-0.5">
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
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}

function SplitPrimitive(props: {
  spec: Extract<WidgetPrimitiveSpec, { kind: "split" }>;
  widgetId?: string;
  inverted?: boolean;
  handlers?: WidgetInteractionHandlers;
}): JSX.Element {
  const isRightCalendar = props.spec.right.kind === "calendar";
  const isLeftCalendar = props.spec.left.kind === "calendar";
  const isCalendarListPair =
    (isRightCalendar && props.spec.left.kind === "list") ||
    (isLeftCalendar && props.spec.right.kind === "list");

  // ADR-0004 T2: Calendar split wide cards enforce 45% / 55% so the 7-column calendar never clips
  const leftWeight = isCalendarListPair
    ? isRightCalendar
      ? 0.45
      : 0.55
    : Math.max(0.25, Math.min(0.75, props.spec.ratio ?? 0.5));
  const rightWeight = 1 - leftWeight;

  const selectedDate = signal<string | null>(null);
  const toggleDate = (iso: string) => {
    selectedDate.set(selectedDate() === iso ? null : iso);
  };

  const linkedLeftItems = computed<readonly WidgetListItem[]>(() => {
    if (props.spec.left.kind !== "list") return [];
    const base = props.spec.left.max_items
      ? props.spec.left.items.slice(0, props.spec.left.max_items)
      : props.spec.left.items;
    if (props.spec.right.kind === "calendar") {
      return filterCalendarSplitItems(base, props.spec.right.events ?? [], selectedDate());
    }
    return base;
  });

  const linkedRightItems = computed<readonly WidgetListItem[]>(() => {
    if (props.spec.right.kind !== "list") return [];
    const base = props.spec.right.max_items
      ? props.spec.right.items.slice(0, props.spec.right.max_items)
      : props.spec.right.items;
    if (props.spec.left.kind === "calendar") {
      return filterCalendarSplitItems(base, props.spec.left.events ?? [], selectedDate());
    }
    return base;
  });

  return (
    <View class="flex-1 flex-row gap-3 min-h-0 overflow-hidden" testID="primitive-split">
      <View style={{ flex: leftWeight }} class="min-w-0 min-h-0 overflow-hidden">
        <If
          when={props.spec.left.kind === "calendar"}
          else={
            <If
              when={props.spec.left.kind === "list" && isRightCalendar}
              else={
                <WidgetPrimitiveRenderer
                  spec={props.spec.left}
                  widgetId={props.widgetId}
                  inverted={props.inverted}
                  compact={true}
                  handlers={props.handlers}
                />
              }
            >
              <ReactiveListPrimitive
                items={linkedLeftItems}
                emptyText={t("widget.calendar.noEvents")}
                inverted={props.inverted}
                handlers={props.handlers}
              />
            </If>
          }
        >
          <CalendarPrimitive
            spec={props.spec.left as Extract<WidgetPrimitiveSpec, { kind: "calendar" }>}
            inverted={props.inverted}
            selectedDate={selectedDate}
            onSelectDate={toggleDate}
            testIdPrefix="split-calendar"
            onEventPress={(uri) => dispatchWidgetAction(uri, undefined, props.handlers)}
          />
        </If>
      </View>

      <View class={`w-[1px] ${props.inverted ? "bg-background/15" : "bg-border/60"}`} />

      <View style={{ flex: rightWeight }} class="min-w-0 min-h-0 overflow-hidden">
        <If
          when={props.spec.right.kind === "calendar"}
          else={
            <If
              when={props.spec.right.kind === "list" && isLeftCalendar}
              else={
                <WidgetPrimitiveRenderer
                  spec={props.spec.right}
                  widgetId={props.widgetId}
                  inverted={props.inverted}
                  compact={true}
                  handlers={props.handlers}
                />
              }
            >
              <ReactiveListPrimitive
                items={linkedRightItems}
                emptyText={t("widget.calendar.noEvents")}
                inverted={props.inverted}
                handlers={props.handlers}
              />
            </If>
          }
        >
          <CalendarPrimitive
            spec={props.spec.right as Extract<WidgetPrimitiveSpec, { kind: "calendar" }>}
            inverted={props.inverted}
            selectedDate={selectedDate}
            onSelectDate={toggleDate}
            testIdPrefix="split-calendar"
            onEventPress={(uri) => dispatchWidgetAction(uri, undefined, props.handlers)}
          />
        </If>
      </View>
    </View>
  );
}

function TabsPrimitive(props: {
  spec: Extract<WidgetPrimitiveSpec, { kind: "tabs" }>;
  widgetId?: string;
  inverted?: boolean;
  handlers?: WidgetInteractionHandlers;
}): JSX.Element {
  const activeTab = signal<string>(
    props.spec.default_tab || props.spec.tabs[0]?.id || "",
  );

  return (
    <View class="flex-1 gap-2 min-h-0 overflow-hidden" testID="primitive-tabs">
      <ToneSegmented
        size="sm"
        value={activeTab}
        items={props.spec.tabs.map((tab) => ({
          value: tab.id,
          label: tab.label,
          testID: `primitive-tab-${tab.id}`,
        }))}
        onChange={(v) => activeTab.set(v)}
      />
      <View class="flex-1 min-h-[120px] overflow-hidden">
        <Each of={props.spec.tabs} key={(tab) => tab.id}>
          {(tab) => (
            <If when={activeTab() === tab().id}>
              <WidgetPrimitiveRenderer
                spec={tab().content}
                widgetId={props.widgetId}
                inverted={props.inverted}
                compact={true}
                handlers={props.handlers}
              />
            </If>
          )}
        </Each>
      </View>
    </View>
  );
}
