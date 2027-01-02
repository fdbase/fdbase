/**
 * ContextUsagePopover — Segmented context-window utilization indicator + native `<TonePopover>`
 * detailing token breakdown, 75%/90% threshold alerts, >=78% prompt-cache hit badge,
 * one-click `/compact` trigger, and optional runtime-inspector shortcut (ZC-16).
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
} from "../../ui";
import { composerLocaleText } from "./composerDraftStore";
import { computeContextUsageDisplay, formatCompactTokens } from "./zcodeChatModel";

export interface ContextUsageBreakdown {
  systemTokens?: number;
  historyTokens?: number;
  toolsTokens?: number;
  cachedTokens?: number;
}

export interface ContextUsagePopoverProps {
  usedTokens: number;
  contextWindow: number;
  breakdown?: ContextUsageBreakdown;
  /** Prompt cache hit ratio in `0..1`; highlighted when `>= 0.78`. */
  cacheHitRatio?: number;
  compacting?: boolean;
  onCompactContext?: () => void;
  onOpenRuntimeInspector?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  compact?: boolean;
  testIDPrefix?: string;
}

export interface ContextSegment {
  id: "system" | "history" | "tools" | "free";
  label: string;
  tokens: number;
  pct: number;
  barClass: string;
}

/** Computes normalized segmented context window shares summing to 100%. */
export function computeContextSegments(
  usedTokens: number,
  contextWindow: number,
  breakdown?: ContextUsageBreakdown,
): ContextSegment[] {
  const safeWindow = Math.max(1, contextWindow);
  const safeUsed = Math.min(safeWindow, Math.max(0, usedTokens));

  let sys = breakdown?.systemTokens ?? 0;
  let hist = breakdown?.historyTokens ?? 0;
  let tools = breakdown?.toolsTokens ?? 0;

  const providedTotal = sys + hist + tools;
  if (providedTotal <= 0 && safeUsed > 0) {
    // Graceful estimated split when backend sends aggregate token count only
    sys = Math.round(safeUsed * 0.14);
    tools = Math.round(safeUsed * 0.18);
    hist = Math.max(0, safeUsed - sys - tools);
  } else if (providedTotal > safeWindow) {
    const scale = safeWindow / providedTotal;
    sys = Math.round(sys * scale);
    tools = Math.round(tools * scale);
    hist = Math.max(0, safeWindow - sys - tools);
  }

  const usedSum = Math.min(safeWindow, sys + hist + tools);
  const free = Math.max(0, safeWindow - usedSum);

  const toPct = (val: number) => Math.round((val / safeWindow) * 100);

  return [
    {
      id: "system",
      label: composerLocaleText("系统与指令", "System & Instructions"),
      tokens: sys,
      pct: toPct(sys),
      barClass: "bg-foreground",
    },
    {
      id: "history",
      label: composerLocaleText("对话历史", "Conversation History"),
      tokens: hist,
      pct: toPct(hist),
      barClass: "bg-cobalt",
    },
    {
      id: "tools",
      label: composerLocaleText("工具与上下文", "Tools & Context"),
      tokens: tools,
      pct: toPct(tools),
      barClass: "bg-attention",
    },
    {
      id: "free",
      label: composerLocaleText("剩余可用", "Available"),
      tokens: free,
      pct: Math.max(0, 100 - toPct(sys) - toPct(hist) - toPct(tools)),
      barClass: "bg-tint-strong",
    },
  ];
}

export function ContextUsagePopover(props: ContextUsagePopoverProps): JSX.Element {
  const internalOpen = signal(false);
  const prefix = () => props.testIDPrefix ?? "composer";
  const isOpen = () => (props.open !== undefined ? props.open : internalOpen());
  const setOpen = (next: boolean) => {
    if (props.open === undefined) internalOpen.set(next);
    props.onOpenChange?.(next);
  };

  const usage = computed(() =>
    computeContextUsageDisplay(props.usedTokens, props.contextWindow),
  );
  const pct = computed(() => Math.round((usage()?.ratio ?? 0) * 100));
  const segments = computed(() =>
    computeContextSegments(props.usedTokens, props.contextWindow, props.breakdown),
  );
  const showCacheBadge = computed(
    () =>
      typeof props.cacheHitRatio === "number" &&
      Number.isFinite(props.cacheHitRatio) &&
      props.cacheHitRatio >= 0.78,
  );

  const ringBorderClass = () => {
    const tone = usage()?.tone;
    if (tone === "danger") return "border-destructive";
    if (tone === "warning") return "border-attention";
    return "border-outline";
  };

  const ringDotClass = () => {
    const tone = usage()?.tone;
    if (tone === "danger") return "bg-destructive";
    if (tone === "warning") return "bg-attention";
    return "bg-foreground";
  };

  return (
    <If when={Boolean(usage())}>
      <TonePopover
        open={isOpen()}
        placement="top"
        align="end"
        offset={6}
        accessibilityLabel={t("agent.context.usage", { pct: pct() })}
        onOpenChange={({ open }) => setOpen(open)}
        trigger={
          <Button
            testID={`${prefix()}-context-usage`}
            accessibilityLabel={t("agent.context.usage", { pct: pct() })}
            style={resolveMotionStyle(MOTION.press)}
            class="h-7 px-2 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.97] flex-row items-center gap-1.5 shrink-0"
          >
            {/* Compact Context Ring Indicator */}
            <View
              class={`w-3.5 h-3.5 rounded-full border-[1.5px] items-center justify-center shrink-0 ${ringBorderClass()}`}
            >
              <View
                style={{
                  width: Math.max(3, Math.round(7 * Math.min(1, Math.max(0.2, usage()?.ratio ?? 0)))),
                  height: Math.max(3, Math.round(7 * Math.min(1, Math.max(0.2, usage()?.ratio ?? 0)))),
                }}
                class={`rounded-full ${ringDotClass()}`}
              />
            </View>
            <If when={!props.compact}>
              <Text
                class={`text-xs font-medium tabular-nums ${
                  usage()?.tone === "danger"
                    ? "text-destructive"
                    : usage()?.tone === "warning"
                      ? "text-attention"
                      : "text-ink-secondary"
                }`}
              >
                {usage()?.label ?? ""}
              </Text>
            </If>
          </Button>
        }
      >
        <TonePopoverContent testID={`${prefix()}-context-popover`} class="w-[296px] gap-2.5 p-1">
          {/* Header */}
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-medium text-foreground">
              {t("agent.context.usage", { pct: pct() })}
            </Text>
            <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
              {t("agent.context.usedTokens", {
                used: formatCompactTokens(props.usedTokens),
                limit: formatCompactTokens(props.contextWindow),
              })}
            </Text>
          </View>

          {/* Segmented Utilization Bar */}
          <View style={G2} class="w-full h-2 rounded-full bg-tint-field overflow-hidden flex-row">
            <Each of={segments()} key={(s) => s.id}>
              {(seg) => (
                <If when={seg().pct > 0}>
                  <View style={{ flexGrow: seg().pct, flexBasis: 0 }} class={`h-full ${seg().barClass}`} />
                </If>
              )}
            </Each>
          </View>

          {/* Breakdown Rows */}
          <View class="gap-1">
            <Each of={segments()} key={(s) => `row-${s.id}`}>
              {(seg) => (
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                    <View class={`w-2 h-2 rounded-full shrink-0 ${seg().barClass}`} />
                    <Text class="text-sm text-ink-secondary truncate">{seg().label}</Text>
                  </View>
                  <Text class="text-xs text-ink-tertiary tabular-nums font-mono shrink-0">
                    {`${formatCompactTokens(seg().tokens)} (${seg().pct}%)`}
                  </Text>
                </View>
              )}
            </Each>
          </View>

          {/* Prompt Cache Hit Rate Highlight (>= 78%) */}
          <If when={showCacheBadge()}>
            <View
              testID={`${prefix()}-context-cache-hit`}
              style={G2}
              class="px-2 py-1 rounded-sm bg-tint-field flex-row items-center justify-between gap-2"
            >
              <Text class="text-sm text-ink-secondary">
                {composerLocaleText("提示词缓存命中率", "Prompt cache hit rate")}
              </Text>
              <ToneBadge
                label={`${Math.round((props.cacheHitRatio ?? 0) * 100)}%`}
                tone="success"
              />
            </View>
          </If>

          {/* 75% / 90% High Usage Warning */}
          <If when={usage()?.tone === "warning" || usage()?.tone === "danger"}>
            <View style={G2} class="px-2 py-1.5 rounded-sm bg-tint-field flex-row items-center gap-1.5">
              <ToneIcon
                name="alert-circle"
                size={13}
                class={usage()?.tone === "danger" ? "tint-destructive" : "tint-attention"}
              />
              <Text
                class={`text-sm flex-1 ${
                  usage()?.tone === "danger" ? "text-destructive" : "text-attention"
                }`}
              >
                {t("agent.context.highWarning")}
              </Text>
            </View>
          </If>

          {/* Honest local compaction behavior note */}
          <If when={Boolean(props.onCompactContext)}>
            <Text class="text-sm text-ink-tertiary leading-snug">
              {t("agent.context.localSummaryNote")}
            </Text>
          </If>

          {/* Actions: One-click /compact & optional Runtime Inspector */}
          <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
            <If
              when={Boolean(props.onOpenRuntimeInspector)}
              else={<View />}
            >
              <Button
                testID={`${prefix()}-context-runtime-btn`}
                style={resolveMotionStyle(MOTION.hover)}
                onPress={() => {
                  setOpen(false);
                  props.onOpenRuntimeInspector?.();
                }}
                class="px-2 py-1 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center gap-1"
              >
                <ToneIcon name="cpu" size={12} class="tint-ink-secondary" />
                <Text class="text-base text-ink-secondary">{t("settings.runtime.inspect")}</Text>
              </Button>
            </If>

            <If when={Boolean(props.onCompactContext)}>
              <ToneButton
                testID={`${prefix()}-context-compact-btn`}
                variant="secondary"
                size="sm"
                busy={Boolean(props.compacting)}
                label={
                  props.compacting
                    ? t("agent.context.compacting")
                    : t("agent.context.compactNow")
                }
                onPress={() => {
                  setOpen(false);
                  props.onCompactContext?.();
                }}
              />
            </If>
          </View>
        </TonePopoverContent>
      </TonePopover>
    </If>
  );
}
