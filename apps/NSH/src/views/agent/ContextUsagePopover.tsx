/**
 * ContextUsagePopover — Compact circular ring progress indicator + direction-aware
 * `<Popover placement="top">` for conversation context window usage (ZC-16):
 * - Native GPUI circular progress ring (`Plot` + `Arc` from `nsh/base/plot`)
 * - 75% warning (`attention`/`warning`) and 90% critical (`destructive`) color tiers
 * - `>=78%` prompt cache hit rate badge
 * - One-click `/compact` trigger
 *
 * Strict invariants:
 * - Zero `onPress` on `<Popover>` trigger (`nsh-no-popover-trigger-onpress`).
 * - Zero Emoji, minimum `text-xs` (>=12px), fill-only surfaces, full zh/en bilingual copy.
 */
import { cleanup, computed, type JSX, type Placement, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { Arc, Plot } from "nsh/base/plot";
import { resolvedLocale, t } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import {
  directionalPopupClasses,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneButton,
  ToneIcon,
  ToneTooltip,
} from "../../ui";
import { formatCompactTokens } from "./zcodeChatModel";

export const CONTEXT_WARNING_RATIO = 0.75;
export const CONTEXT_DANGER_RATIO = 0.9;
export const CACHE_HIT_BADGE_MIN_PCT = 78;

export interface ContextUsageStats {
  usedTokens: number;
  contextWindow: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheHitRatePct?: number | null;
}

export interface ComputedContextMetrics {
  usedTokens: number;
  contextWindow: number;
  ratio: number;
  pct: number;
  tone: "neutral" | "warning" | "danger";
  cacheHitRatePct: number | null;
  showCacheBadge: boolean;
  formattedUsed: string;
  formattedWindow: string;
  triggerLabel: string;
}

export interface ContextUsagePopoverProps {
  usedTokens: number;
  contextWindow: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheHitRatePct?: number | null;
  compacting?: boolean;
  /** Compact narrow-toolbar mode (ring only, hides inline text label). */
  compact?: boolean;
  onCompact?: () => void | Promise<void>;
  onCloseRestoreFocus?: () => void;
  testIDPrefix?: string;
}

/** Computes ring fill ratio, 75%/90% tone, `>=78%` cache hit badge, and compact labels. */
export function computeContextRingMetrics(
  stats: ContextUsageStats,
): ComputedContextMetrics | null {
  if (!Number.isFinite(stats.contextWindow) || stats.contextWindow <= 0) {
    return null;
  }
  const safeUsed = Math.max(0, Number.isFinite(stats.usedTokens) ? stats.usedTokens : 0);
  const ratio = Math.min(1, safeUsed / stats.contextWindow);
  const pct = Math.round(ratio * 100);
  const tone: "neutral" | "warning" | "danger" =
    ratio >= CONTEXT_DANGER_RATIO
      ? "danger"
      : ratio >= CONTEXT_WARNING_RATIO
        ? "warning"
        : "neutral";

  let resolvedCachePct: number | null = null;
  if (typeof stats.cacheHitRatePct === "number" && Number.isFinite(stats.cacheHitRatePct)) {
    resolvedCachePct = Math.max(0, Math.min(100, Math.round(stats.cacheHitRatePct)));
  } else if (
    typeof stats.cacheReadTokens === "number" &&
    Number.isFinite(stats.cacheReadTokens) &&
    stats.cacheReadTokens > 0
  ) {
    const denom = Math.max(
      stats.cacheReadTokens,
      stats.inputTokens && stats.inputTokens > 0 ? stats.inputTokens : safeUsed,
    );
    if (denom > 0) {
      resolvedCachePct = Math.max(
        0,
        Math.min(100, Math.round((stats.cacheReadTokens / denom) * 100)),
      );
    }
  }

  const formattedUsed = formatCompactTokens(safeUsed);
  const formattedWindow = formatCompactTokens(stats.contextWindow);
  const triggerLabel = safeUsed > 0 ? `${pct}%` : formattedWindow;

  return {
    usedTokens: safeUsed,
    contextWindow: stats.contextWindow,
    ratio,
    pct,
    tone,
    cacheHitRatePct: resolvedCachePct,
    showCacheBadge: resolvedCachePct !== null && resolvedCachePct >= CACHE_HIT_BADGE_MIN_PCT,
    formattedUsed,
    formattedWindow,
    triggerLabel,
  };
}

function CircularUsageRing(props: {
  ratio: number;
  tone: "neutral" | "warning" | "danger";
  size: number;
}): JSX.Element {
  const startAngle = -Math.PI / 2;
  const clamped = () => Math.max(0, Math.min(1, props.ratio));
  const endAngle = () => startAngle + Math.max(clamped() > 0 ? 0.04 : 0, clamped()) * Math.PI * 2;
  const fillClass = () =>
    props.tone === "danger"
      ? "fill-destructive"
      : props.tone === "warning"
        ? "fill-warning"
        : "fill-foreground";

  return (
    <View
      style={{ width: props.size, height: props.size }}
      class="items-center justify-center shrink-0"
    >
      <Plot
        data={[{ x: 0, y: 1 }]}
        x={(d) => d.x}
        y={(d) => d.y}
        style={{ width: props.size, height: props.size }}
      >
        <Arc
          startAngle={0}
          endAngle={Math.PI * 2}
          innerRadius={0.64}
          outerRadius={0.96}
          class="fill-tint-strong"
        />
        <If when={clamped() > 0}>
          <Arc
            startAngle={startAngle}
            endAngle={endAngle()}
            innerRadius={0.64}
            outerRadius={0.96}
            cornerRadius={2}
            class={fillClass()}
          />
        </If>
      </Plot>
    </View>
  );
}

export function ContextUsagePopover(props: ContextUsagePopoverProps): JSX.Element {
  const open = signal(false);
  const popupPlacement = signal<Placement>("top");

  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";

  const metrics = computed(() =>
    computeContextRingMetrics({
      usedTokens: props.usedTokens,
      contextWindow: props.contextWindow,
      inputTokens: props.inputTokens,
      outputTokens: props.outputTokens,
      cacheReadTokens: props.cacheReadTokens,
      cacheHitRatePct: props.cacheHitRatePct,
    }),
  );

  const closePopover = () => {
    if (!open()) return;
    open.set(false);
    props.onCloseRestoreFocus?.();
  };

  const unregisterEsc = registerEscapeDismiss(
    2,
    () => {
      if (!open()) return false;
      closePopover();
      return true;
    },
    `${prefix()}-context-usage-popover`,
  );

  cleanup(() => {
    unregisterEsc();
  });

  const dirClasses = () => directionalPopupClasses(popupPlacement());

  const toneTextClass = () => {
    const tone = metrics()?.tone;
    if (tone === "danger") return "text-destructive";
    if (tone === "warning") return "text-attention";
    return "text-ink-tertiary";
  };

  return (
    <If when={Boolean(metrics())}>
      <Popover
        open={open()}
        placement="top"
        align="end"
        offset={8}
        closeOnEscape={true}
        closeOnPressOutside={true}
        popupStyle={resolveMotionStyle(MOTION.popover)}
        popupStartingClass={dirClasses().startingClass}
        popupEndingClass={dirClasses().endingClass}
        popupClass="w-[276px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-3 gap-2.5"
        onPosition={({ placement }) => popupPlacement.set(placement)}
        onOpenChange={({ open: next }) => {
          const prev = open();
          open.set(next);
          if (prev && !next) {
            props.onCloseRestoreFocus?.();
          }
        }}
        trigger={
          <Button
            testID={`${prefix()}-context-usage`}
            selected={open()}
            accessibilityLabel={t("agent.context.label")}
            tooltip={
              <ToneTooltip
                label={
                  isZh()
                    ? `上下文窗口 · ${metrics()?.formattedUsed ?? "0"} / ${metrics()?.formattedWindow ?? ""}`
                    : `Context window · ${metrics()?.formattedUsed ?? "0"} / ${metrics()?.formattedWindow ?? ""}`
                }
                placement="top"
              />
            }
            style={resolveMotionStyle(MOTION.press)}
            class={`h-7 rounded-[12px] bg-tint-field hover:bg-tint-strong active:scale-[0.97] flex-row items-center gap-1.5 shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
              props.compact ? "px-1.5" : "px-2"
            }`}
          >
            <CircularUsageRing
              ratio={metrics()?.ratio ?? 0}
              tone={metrics()?.tone ?? "neutral"}
              size={15}
            />
            <If when={!props.compact}>
              <Text
                testID={`${prefix()}-context-usage-text`}
                class={`text-xs font-medium tabular-nums shrink-0 ${toneTextClass()}`}
              >
                {metrics()?.triggerLabel ?? ""}
              </Text>
            </If>
          </Button>
        }
      >
        <View testID={`${prefix()}-context-popover`} class="gap-2.5">
          {/* Header: Ring + Usage Summary */}
          <View class="flex-row items-center gap-3">
            <CircularUsageRing
              ratio={metrics()?.ratio ?? 0}
              tone={metrics()?.tone ?? "neutral"}
              size={38}
            />
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-semibold text-foreground">
                  {t("agent.context.label")}
                </Text>
                <Text class={`text-xs font-semibold tabular-nums ${toneTextClass()}`}>
                  {`${metrics()?.pct ?? 0}%`}
                </Text>
              </View>
              <Text class="text-xs text-ink-secondary tabular-nums">
                {`${metrics()?.formattedUsed ?? "0"} / ${metrics()?.formattedWindow ?? ""}`}
              </Text>
            </View>
          </View>

          {/* Threshold Advisory (75% warning / 90% critical) */}
          <If when={metrics()?.tone === "warning" || metrics()?.tone === "danger"}>
            <View
              testID={`${prefix()}-context-warning`}
              style={G2}
              class="px-2.5 py-1.5 rounded-[8px] bg-tint-field flex-row items-center gap-1.5"
            >
              <ToneIcon
                name="alert-circle"
                size={13}
                class={
                  metrics()?.tone === "danger"
                    ? "tint-destructive shrink-0"
                    : "tint-attention shrink-0"
                }
              />
              <Text
                class={`text-xs flex-1 ${
                  metrics()?.tone === "danger" ? "text-destructive" : "text-attention"
                }`}
              >
                {metrics()?.tone === "danger"
                  ? isZh()
                    ? "上下文即将满载，建议立即压缩以防截断"
                    : "Context nearly full. Compact now to avoid truncation."
                  : isZh()
                    ? "上下文已超过 75%，可随时压缩释放窗口"
                    : "Context above 75%. Compact to reclaim space."}
              </Text>
            </View>
          </If>

          {/* >=78% Prompt Cache Hit Rate Badge */}
          <If when={Boolean(metrics()?.showCacheBadge)}>
            <View
              testID={`${prefix()}-context-cache-badge`}
              style={G2}
              class="px-2.5 py-1.5 rounded-[8px] bg-tint-field flex-row items-center justify-between gap-2"
            >
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="zap" size={13} class="tint-added shrink-0" />
                <Text class="text-xs font-medium text-foreground">
                  {isZh() ? "缓存命中率高" : "High cache hit rate"}
                </Text>
              </View>
              <Text class="text-xs font-mono font-medium text-added tabular-nums">
                {`${metrics()?.cacheHitRatePct ?? 0}%`}
              </Text>
            </View>
          </If>

          {/* Optional Breakdown Rows */}
          <If
            when={
              (props.inputTokens ?? 0) > 0 ||
              (props.outputTokens ?? 0) > 0 ||
              (props.cacheReadTokens ?? 0) > 0
            }
          >
            <View class="gap-1 pt-0.5 border-t border-border">
              <If when={(props.inputTokens ?? 0) > 0}>
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-ink-tertiary">
                    {isZh() ? "输入 Token" : "Input tokens"}
                  </Text>
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                    {formatCompactTokens(props.inputTokens ?? 0)}
                  </Text>
                </View>
              </If>
              <If when={(props.outputTokens ?? 0) > 0}>
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-ink-tertiary">
                    {isZh() ? "输出 Token" : "Output tokens"}
                  </Text>
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                    {formatCompactTokens(props.outputTokens ?? 0)}
                  </Text>
                </View>
              </If>
              <If when={(props.cacheReadTokens ?? 0) > 0}>
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-ink-tertiary">
                    {isZh() ? "缓存读取" : "Cache read"}
                  </Text>
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                    {formatCompactTokens(props.cacheReadTokens ?? 0)}
                  </Text>
                </View>
              </If>
            </View>
          </If>

          {/* One-Click `/compact` Action */}
          <If when={Boolean(props.onCompact)}>
            <View class="pt-1 border-t border-border">
              <ToneButton
                variant="secondary"
                size="sm"
                busy={Boolean(props.compacting)}
                label={isZh() ? "压缩上下文 (/compact)" : "Compact context (/compact)"}
                testID={`${prefix()}-context-compact-btn`}
                class="w-full"
                onPress={() => {
                  closePopover();
                  void Promise.resolve(props.onCompact?.());
                }}
              />
            </View>
          </If>
        </View>
      </Popover>
    </If>
  );
}
