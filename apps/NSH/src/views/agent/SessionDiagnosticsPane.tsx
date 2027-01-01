/**
 * SessionDiagnosticsPane — Inspector pane showing per-turn Token consumption,
 * prompt cache hit rate, TTFT, and total latency (`ZC-27`).
 *
 * - All numeric readouts strictly use `tabular-nums`.
 * - Highlights healthy prompt cache hit rate (`>= 78%`) in `text-added`.
 * - Provides fixed-width `<ToneCopyButton />` to export redacted session metrics JSON.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import { ToneBadge, ToneButton, ToneCopyButton, ToneEmpty, ToneIcon } from "../../ui";
import { G2 } from "./motionPresets";
import { formatCompactTokens, formatToolDuration } from "./zcodeChatModel";

export interface TurnDiagnosticEntry {
  turnId: string;
  turnIndex: number;
  model?: string | null;
  provider?: string | null;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  ttftMs?: number | null;
  totalLatencyMs?: number | null;
  toolCallCount?: number;
  status?: "completed" | "failed" | "cancelled" | "running";
  createdAt?: string | null;
}

export interface SessionDiagnosticsAggregate {
  totalTurns: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCacheReadTokens: number;
  totalTokens: number;
  cacheHitRatePct: number | null;
  avgTtftMs: number | null;
  avgLatencyMs: number | null;
}

export function computeTurnCacheHitRate(
  turn: Pick<TurnDiagnosticEntry, "promptTokens" | "cacheReadTokens">,
): number | null {
  const prompt = Math.max(0, Number.isFinite(turn.promptTokens) ? turn.promptTokens : 0);
  const cached = Math.max(
    0,
    typeof turn.cacheReadTokens === "number" && Number.isFinite(turn.cacheReadTokens)
      ? turn.cacheReadTokens
      : 0,
  );
  if (prompt <= 0 && cached <= 0) return null;
  const denom = Math.max(prompt, cached);
  return Math.min(100, Math.round((cached / denom) * 1000) / 10);
}

export function computeSessionDiagnosticsAggregate(
  turns: readonly TurnDiagnosticEntry[],
): SessionDiagnosticsAggregate {
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCacheReadTokens = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let latencySum = 0;
  let latencyCount = 0;

  for (const t of turns) {
    totalPromptTokens += Math.max(0, Number.isFinite(t.promptTokens) ? t.promptTokens : 0);
    totalCompletionTokens += Math.max(
      0,
      Number.isFinite(t.completionTokens) ? t.completionTokens : 0,
    );
    totalCacheReadTokens += Math.max(
      0,
      typeof t.cacheReadTokens === "number" && Number.isFinite(t.cacheReadTokens)
        ? t.cacheReadTokens
        : 0,
    );
    if (typeof t.ttftMs === "number" && Number.isFinite(t.ttftMs) && t.ttftMs >= 0) {
      ttftSum += t.ttftMs;
      ttftCount += 1;
    }
    if (
      typeof t.totalLatencyMs === "number" &&
      Number.isFinite(t.totalLatencyMs) &&
      t.totalLatencyMs >= 0
    ) {
      latencySum += t.totalLatencyMs;
      latencyCount += 1;
    }
  }

  const cacheHitRatePct = computeTurnCacheHitRate({
    promptTokens: totalPromptTokens,
    cacheReadTokens: totalCacheReadTokens,
  });

  return {
    totalTurns: turns.length,
    totalPromptTokens,
    totalCompletionTokens,
    totalCacheReadTokens,
    totalTokens: totalPromptTokens + totalCompletionTokens,
    cacheHitRatePct,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
  };
}

export interface SessionDiagnosticsPaneProps {
  conversationTitle?: string | null;
  turns: TurnDiagnosticEntry[];
  onRefresh?: () => void;
  testIDPrefix?: string;
}

function MetricCard(props: {
  label: string;
  value: string;
  sublabel?: string;
  highlightSuccess?: boolean;
}): JSX.Element {
  return (
    <View style={G2} class="flex-1 min-w-[120px] rounded-xl bg-surface p-3 gap-0.5">
      <Text class="text-xs text-ink-tertiary truncate">{props.label}</Text>
      <Text
        class={`text-base font-semibold tabular-nums ${
          props.highlightSuccess ? "text-added" : "text-foreground"
        }`}
      >
        {props.value}
      </Text>
      <If when={Boolean(props.sublabel)}>
        <Text class="text-xs text-ink-tertiary tabular-nums truncate">
          {props.sublabel ?? ""}
        </Text>
      </If>
    </View>
  );
}

export function SessionDiagnosticsPane(props: SessionDiagnosticsPaneProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "session-diagnostics-pane";
  const agg = () => computeSessionDiagnosticsAggregate(props.turns);

  const exportJson = () => {
    try {
      return JSON.stringify(
        {
          conversationTitle: props.conversationTitle ?? null,
          aggregate: agg(),
          turns: props.turns,
        },
        null,
        2,
      );
    } catch {
      return "";
    }
  };

  return (
    <View testID={prefix()} class="flex-1 min-h-0 flex-col bg-background">
      {/* Header */}
      <View class="px-3.5 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="sigma" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm font-semibold text-foreground truncate">
            {isEn() ? "Session diagnostics" : "会话性能诊断"}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={props.turns.length > 0}>
            <ToneCopyButton
              text={() => exportJson()}
              size="icon"
              tooltip={isEn() ? "Copy diagnostics JSON" : "复制诊断 JSON"}
              testID={`${prefix()}-copy`}
            />
          </If>
          <If when={Boolean(props.onRefresh)}>
            <ToneButton
              variant="ghost"
              size="icon"
              accessibilityLabel={isEn() ? "Refresh diagnostics" : "刷新诊断数据"}
              onPress={() => props.onRefresh?.()}
            >
              <ToneIcon name="refresh-cw" size={13} class="tint-ink-secondary" />
            </ToneButton>
          </If>
        </View>
      </View>

      <If
        when={props.turns.length > 0}
        else={
          <View testID={`${prefix()}-empty`} class="flex-1 items-center justify-center p-6">
            <ToneEmpty
              title={isEn() ? "No turn metrics yet" : "暂无轮次诊断数据"}
              description={
                isEn()
                  ? "Send a message to inspect per-turn tokens, prompt cache hit rate, TTFT, and total latency."
                  : "发送消息后可在此查看每轮 Token 用量、提示词缓存命中率、首字延迟与总耗时。"
              }
            />
          </View>
        }
      >
        <Scroll class="flex-1 min-h-0">
          <View class="p-3.5 gap-3">
            {/* Summary Metric Grid */}
            <View testID={`${prefix()}-summary`} class="flex-row flex-wrap gap-2">
              <MetricCard
                label={isEn() ? "Total tokens" : "累计 Token"}
                value={formatCompactTokens(agg().totalTokens)}
                sublabel={`${formatCompactTokens(agg().totalPromptTokens)} in · ${formatCompactTokens(agg().totalCompletionTokens)} out`}
              />
              <MetricCard
                label={isEn() ? "Cache hit rate" : "缓存命中率"}
                value={agg().cacheHitRatePct !== null ? `${agg().cacheHitRatePct}%` : "—"}
                sublabel={
                  agg().totalCacheReadTokens > 0
                    ? `${formatCompactTokens(agg().totalCacheReadTokens)} ${isEn() ? "cached" : "命中"}`
                    : undefined
                }
                highlightSuccess={(agg().cacheHitRatePct ?? 0) >= 78}
              />
              <MetricCard
                label={isEn() ? "Avg TTFT" : "平均首字延迟"}
                value={agg().avgTtftMs !== null ? formatToolDuration(agg().avgTtftMs) : "—"}
              />
              <MetricCard
                label={isEn() ? "Avg latency" : "平均总耗时"}
                value={agg().avgLatencyMs !== null ? formatToolDuration(agg().avgLatencyMs) : "—"}
              />
            </View>

            {/* Per-turn list */}
            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-semibold text-ink-secondary">
                  {isEn() ? "Per-turn breakdown" : "逐轮明细"}
                </Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {isEn() ? `${agg().totalTurns} turns` : `共 ${agg().totalTurns} 轮`}
                </Text>
              </View>

              <View testID={`${prefix()}-turns`} class="gap-1.5">
                <Each of={props.turns} key={(item) => item.turnId}>
                  {(turn) => {
                    const hitRate = () => computeTurnCacheHitRate(turn());
                    const ttft = () => formatToolDuration(turn().ttftMs);
                    const totalLat = () => formatToolDuration(turn().totalLatencyMs);
                    const totalTok = () =>
                      Math.max(0, turn().promptTokens) + Math.max(0, turn().completionTokens);

                    return (
                      <View
                        testID={`${prefix()}-turn-${turn().turnId}`}
                        style={G2}
                        class="rounded-lg bg-surface p-2.5 gap-1.5"
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                            <Text class="text-xs font-mono font-semibold text-foreground tabular-nums shrink-0">
                              #{String(turn().turnIndex + 1).padStart(2, "0")}
                            </Text>
                            <If when={Boolean(turn().model)}>
                              <Text class="text-xs font-mono text-ink-secondary truncate flex-1">
                                {turn().model ?? ""}
                              </Text>
                            </If>
                          </View>
                          <If when={turn().status === "failed"}>
                            <ToneBadge label={isEn() ? "Failed" : "失败"} tone="danger" />
                          </If>
                        </View>

                        <View class="flex-row items-center justify-between gap-2 flex-wrap">
                          <Text class="text-xs text-ink-secondary tabular-nums">
                            {formatCompactTokens(totalTok())} tok ({formatCompactTokens(turn().promptTokens)}/{formatCompactTokens(turn().completionTokens)})
                          </Text>
                          <View class="flex-row items-center gap-2 shrink-0">
                            <If when={hitRate() !== null}>
                              <Text
                                class={`text-xs font-medium tabular-nums ${
                                  (hitRate() ?? 0) >= 78 ? "text-added" : "text-ink-tertiary"
                                }`}
                              >
                                {isEn() ? `Cache ${hitRate()}%` : `缓存 ${hitRate()}%`}
                              </Text>
                            </If>
                            <If when={Boolean(ttft())}>
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                TTFT {ttft()}
                              </Text>
                            </If>
                            <If when={Boolean(totalLat())}>
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {totalLat()}
                              </Text>
                            </If>
                          </View>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          </View>
        </Scroll>
      </If>
    </View>
  );
}
