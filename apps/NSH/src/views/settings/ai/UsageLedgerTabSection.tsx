/**
 * UsageLedgerTabSection — Gateway Token Ledger (7d/30d/90d) and local CLI quota
 * snapshots rendered with tabular-nums precision and flat 4px solid progress bars.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../../lib/api";
import { t } from "../../../lib/i18n";
import type { UsageLimitSnapshot, UsageSummary } from "../../../lib/types";
import { G2, ToneSegmented, type ToneSegmentedItem } from "../../../ui";
import { computeUsageBreakdown, formatCompactTokenCount } from "./aiSettingsHelpers";

export interface UsageLedgerTabSectionProps {
  usageLimits: () => UsageLimitSnapshot[];
}

type UsageRangeDays = "7" | "30" | "90";

export function UsageLedgerTabSection(props: UsageLedgerTabSectionProps): JSX.Element {
  const days = signal<UsageRangeDays>("30");
  const summary = signal<UsageSummary | null>(null);
  const loading = signal(false);
  const errorMsg = signal<string | null>(null);

  let reqSeq = 0;

  effect(() => {
    const selectedDays = days();
    const seq = ++reqSeq;
    loading.set(true);
    errorMsg.set(null);

    void apiClient
      .getUsageSummary(Number(selectedDays))
      .then((res) => {
        if (seq !== reqSeq) return;
        summary.set(res);
      })
      .catch((err) => {
        if (seq !== reqSeq) return;
        errorMsg.set(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (seq === reqSeq) loading.set(false);
      });
  });

  const rangeItems = (): ToneSegmentedItem<UsageRangeDays>[] => [
    { value: "7", label: t("settings.ai.usage.range7d"), testID: "ai-usage-range-7" },
    { value: "30", label: t("settings.ai.usage.range30d"), testID: "ai-usage-range-30" },
    { value: "90", label: t("settings.ai.usage.range90d"), testID: "ai-usage-range-90" },
  ];

  const totalRequests = () => summary()?.total_requests ?? 0;
  const promptTokens = () => summary()?.prompt_tokens ?? 0;
  const completionTokens = () => summary()?.completion_tokens ?? 0;
  const totalTokens = () => promptTokens() + completionTokens();
  const breakdownRows = () => computeUsageBreakdown(summary()?.by_model ?? []);

  return (
    <View class="gap-6">
      {/* Section 1: Gateway Token Ledger */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between px-1 gap-3">
          <Text class="text-xs font-medium text-ink-tertiary">
            {t("settings.ai.usage.section")}
          </Text>
          <ToneSegmented
            size="sm"
            items={rangeItems()}
            value={() => days()}
            accessibilityLabel={t("settings.ai.usage.section")}
            testID="ai-usage-range"
            class="w-[220px] shrink-0"
            onChange={(next) => days.set(next)}
          />
        </View>

        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          {/* 4-column compact metric strip */}
          <View class="flex-row items-center">
            <View class="flex-1 min-w-0 px-4 py-3 gap-0.5">
              <Text class="text-xs text-ink-tertiary">
                {t("settings.ai.usage.totalRequests")}
              </Text>
              <Text
                testID="ai-usage-total-requests"
                class="text-base font-semibold text-foreground tabular-nums"
              >
                {formatCompactTokenCount(totalRequests())}
              </Text>
            </View>

            <View class="flex-1 min-w-0 px-4 py-3 border-l border-border gap-0.5">
              <Text class="text-xs text-ink-tertiary">
                {t("settings.ai.usage.totalTokens")}
              </Text>
              <Text
                testID="ai-usage-total-tokens"
                class="text-base font-semibold text-foreground tabular-nums"
              >
                {formatCompactTokenCount(totalTokens())}
              </Text>
            </View>

            <View class="flex-1 min-w-0 px-4 py-3 border-l border-border gap-0.5">
              <Text class="text-xs text-ink-tertiary">
                {t("settings.ai.usage.promptTokens")}
              </Text>
              <Text
                testID="ai-usage-prompt-tokens"
                class="text-base font-semibold text-foreground tabular-nums"
              >
                {formatCompactTokenCount(promptTokens())}
              </Text>
            </View>

            <View class="flex-1 min-w-0 px-4 py-3 border-l border-border gap-0.5">
              <Text class="text-xs text-ink-tertiary">
                {t("settings.ai.usage.completionTokens")}
              </Text>
              <Text
                testID="ai-usage-completion-tokens"
                class="text-base font-semibold text-foreground tabular-nums"
              >
                {formatCompactTokenCount(completionTokens())}
              </Text>
            </View>
          </View>

          <If when={Boolean(errorMsg())}>
            <View class="px-4 py-2.5 border-t border-border">
              <Text class="text-xs text-destructive">{errorMsg()}</Text>
            </View>
          </If>

          {/* Breakdown by Model */}
          <If when={!errorMsg() && !loading() && breakdownRows().length === 0}>
            <View class="px-4 py-3 border-t border-border">
              <Text class="text-xs text-ink-secondary">
                {t("settings.ai.usage.empty")}
              </Text>
            </View>
          </If>

          <If when={breakdownRows().length > 0}>
            <View class="border-t border-border">
              <Each of={breakdownRows()} key={(row) => row.model}>
                {(row, idx) => {
                  const fillPct = () => Math.min(100, Math.max(0, row().sharePct));
                  return (
                    <View
                      testID={`ai-usage-model-${row().model}`}
                      class={`px-4 py-2.5 gap-1.5 ${idx() > 0 ? "border-t border-border" : ""}`}
                    >
                      <View class="flex-row items-center justify-between gap-3">
                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                          <Text class="text-xs font-mono font-medium text-foreground truncate">
                            {row().model}
                          </Text>
                          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                            {t("settings.ai.usage.requestsMeta", {
                              count: row().requests,
                            })}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-3 shrink-0">
                          <Text class="text-xs font-medium text-foreground tabular-nums">
                            {formatCompactTokenCount(row().totalTokens)}
                          </Text>
                          <Text class="text-xs text-ink-tertiary tabular-nums w-11 text-right">
                            {`${row().sharePct.toFixed(1)}%`}
                          </Text>
                        </View>
                      </View>
                      <View class="h-1 w-full rounded-full bg-tint-strong overflow-hidden flex-row">
                        <View
                          class="h-full bg-primary"
                          style={{ flexGrow: fillPct() }}
                        />
                        <View style={{ flexGrow: Math.max(0, 100 - fillPct()) }} />
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </View>

      {/* Section 2: Local CLI Quota Snapshots */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {t("settings.ai.usage.localQuotaSection")}
        </Text>

        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          <If when={props.usageLimits().length === 0}>
            <View class="px-4 py-3">
              <Text class="text-xs text-ink-secondary">
                {t("settings.ai.usage.localQuotaEmpty")}
              </Text>
            </View>
          </If>

          <If when={props.usageLimits().length > 0}>
            <Each
              of={props.usageLimits()}
              key={(item) => `${item.provider}:${item.profileId ?? item.windowLabel ?? ""}`}
            >
              {(item, idx) => {
                const computedPct = () => {
                  if (item().utilizationPct != null && Number.isFinite(item().utilizationPct)) {
                    return Math.min(100, Math.max(0, item().utilizationPct!));
                  }
                  const limit = item().limitTokens ?? 0;
                  if (limit > 0) {
                    return Math.min(100, Math.max(0, (item().usedTokens / limit) * 100));
                  }
                  return 0;
                };

                const tokenMeta = () => {
                  const used = formatCompactTokenCount(item().usedTokens);
                  const limit = item().limitTokens;
                  if (limit != null && limit > 0) {
                    return `${used} / ${formatCompactTokenCount(limit)}`;
                  }
                  return used;
                };

                return (
                  <View
                    testID={`ai-local-quota-${item().provider}`}
                    class={`px-4 py-3 gap-1.5 ${idx() > 0 ? "border-t border-border" : ""}`}
                  >
                    <View class="flex-row items-center justify-between gap-3">
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <Text class="text-sm font-medium text-foreground">
                          {item().provider}
                        </Text>
                        <If when={Boolean(item().windowLabel)}>
                          <Text class="text-xs text-ink-tertiary">
                            {item().windowLabel}
                          </Text>
                        </If>
                      </View>
                      <View class="flex-row items-center gap-3 shrink-0">
                        <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                          {tokenMeta()}
                        </Text>
                        <Text class="text-xs text-ink-tertiary tabular-nums w-10 text-right">
                          {`${Math.round(computedPct())}%`}
                        </Text>
                      </View>
                    </View>

                    <View class="h-1 w-full rounded-full bg-tint-strong overflow-hidden flex-row">
                      <View
                        class="h-full bg-primary"
                        style={{ flexGrow: computedPct() }}
                      />
                      <View style={{ flexGrow: Math.max(0, 100 - computedPct()) }} />
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>
        </View>
      </View>
    </View>
  );
}
