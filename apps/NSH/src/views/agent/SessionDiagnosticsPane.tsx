/**
 * SessionDiagnosticsPane — Per-turn token usage, cache hit ratio, tool count & latency
 * diagnostics inspector inside the Agent right dock (ZC-27).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ToneBadge, ToneCopyButton, ToneEmpty } from "../../ui";
import { G2 } from "./motionPresets";
import { formatCompactTokens, formatToolDuration } from "./zcodeChatModel";

export interface TurnDiagnosticMetric {
  turnId: string;
  turnIndex: number;
  model?: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  latencyMs: number;
  toolCallCount: number;
  createdAt: string;
}

export interface SessionDiagnosticsPaneProps {
  metrics: TurnDiagnosticMetric[];
  contextUsedTokens: number;
  contextWindow: number;
  engineLabel: string;
  testID?: string;
}

export function SessionDiagnosticsPane(props: SessionDiagnosticsPaneProps): JSX.Element {
  const totalPrompt = () => props.metrics.reduce((acc, m) => acc + m.promptTokens, 0);
  const totalCompletion = () => props.metrics.reduce((acc, m) => acc + m.completionTokens, 0);
  const totalCached = () => props.metrics.reduce((acc, m) => acc + m.cachedTokens, 0);
  const cacheHitPct = () => {
    const prompt = totalPrompt();
    if (prompt <= 0) return 0;
    return Math.min(100, Math.round((totalCached() / prompt) * 100));
  };

  const exportSnapshot = () =>
    JSON.stringify(
      {
        engine: props.engineLabel,
        contextUsedTokens: props.contextUsedTokens,
        contextWindow: props.contextWindow,
        totalPromptTokens: totalPrompt(),
        totalCompletionTokens: totalCompletion(),
        cacheHitPct: cacheHitPct(),
        turns: props.metrics,
      },
      null,
      2,
    );

  return (
    <View
      testID={props.testID ?? "agent-session-diagnostics-pane"}
      class="flex-1 bg-background flex-col min-h-0"
    >
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
        <Text class="text-base font-medium text-ink-secondary">{t("settings.diag.title")}</Text>
        <ToneCopyButton
          text={exportSnapshot}
          label={t("settings.diag.copySnapshot")}
          copiedLabel={t("settings.diag.copied")}
          testID="session-diag-copy-btn"
        />
      </View>

      <Scroll class="flex-1" contentClass="p-3 gap-3">
        <View style={G2} class="rounded-lg bg-surface p-3 gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base text-ink-secondary">{t("settings.runtime.engine")}</Text>
            <Text class="text-sm font-medium text-foreground truncate">{props.engineLabel}</Text>
          </View>
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base text-ink-secondary">{t("settings.usage.promptTokens")}</Text>
            <Text class="text-sm font-mono text-foreground tabular-nums">
              {formatCompactTokens(totalPrompt())}
            </Text>
          </View>
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base text-ink-secondary">{t("settings.usage.completionTokens")}</Text>
            <Text class="text-sm font-mono text-foreground tabular-nums">
              {formatCompactTokens(totalCompletion())}
            </Text>
          </View>
          <If when={props.contextWindow > 0}>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">{t("agent.context.label")}</Text>
              <Text class="text-sm font-mono text-foreground tabular-nums">
                {t("agent.context.usedTokens", {
                  used: formatCompactTokens(props.contextUsedTokens),
                  limit: formatCompactTokens(props.contextWindow),
                })}
              </Text>
            </View>
          </If>
          <If when={cacheHitPct() > 0}>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-base text-ink-secondary">Cache Hit</Text>
              <ToneBadge
                label={`${cacheHitPct()}%`}
                tone={cacheHitPct() >= 78 ? "success" : "neutral"}
              />
            </View>
          </If>
        </View>

        <If
          when={props.metrics.length > 0}
          else={<ToneEmpty title={t("settings.usage.empty")} />}
        >
          <View style={G2} class="rounded-lg bg-surface overflow-hidden">
            <Each of={props.metrics} key={(m) => m.turnId}>
              {(metric, idx) => (
                <View
                  class={`px-3 py-2 gap-1 ${
                    idx() < props.metrics.length - 1 ? "border-b border-border" : ""
                  }`}
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-base font-medium text-foreground tabular-nums">
                      {`#${metric().turnIndex + 1} · ${metric().model || props.engineLabel}`}
                    </Text>
                    <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                      {formatToolDuration(metric().latencyMs) || "—"}
                    </Text>
                  </View>
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-sm font-mono text-ink-secondary tabular-nums">
                      {`in ${formatCompactTokens(metric().promptTokens)} · out ${formatCompactTokens(metric().completionTokens)}`}
                    </Text>
                    <If when={metric().toolCallCount > 0}>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {`${metric().toolCallCount} tools`}
                      </Text>
                    </If>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
