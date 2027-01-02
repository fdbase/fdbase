/**
 * ProviderUsageSubpane — Instance-scoped PG17 usage ledger (by model, by provider, by day)
 * paired with passive local Edge `usageLimits` quota bars (ZC-22).
 * Empty local quotas are cleanly hidden (never renders empty placeholder quota cards).
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId } from "../../lib/store";
import type { UsageLimitSnapshot, UsageSummary } from "../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { SettingsGroupCard, SettingsPageHeader } from "./SettingsPrimitives";

export interface ProviderUsageSubpaneProps {
  readOnly?: boolean;
}

type UsageRangeKey = "7" | "30" | "90";

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function clampPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function ProviderUsageSubpane(_props?: ProviderUsageSubpaneProps): JSX.Element {
  const range = signal<UsageRangeKey>("30");
  const loading = signal(false);
  const summary = signal<UsageSummary | null>(null);
  const localLimits = signal<UsageLimitSnapshot[]>([]);
  const errorMsg = signal<string | null>(null);
  let abortCtrl: AbortController | null = null;

  cleanup(() => {
    abortCtrl?.abort();
  });

  const loadUsage = async () => {
    abortCtrl?.abort();
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    loading.set(true);
    errorMsg.set(null);
    try {
      const days = Number(range());
      const [usageData, limitsData] = await Promise.all([
        apiClient.getUsageSummary(days, ctrl.signal).catch((err) => {
          errorMsg.set(err instanceof Error ? err.message : String(err));
          return null;
        }),
        nativeBridge.usageLimits().catch((): UsageLimitSnapshot[] => []),
      ]);
      if (ctrl.signal.aborted) return;
      if (usageData) summary.set(usageData);
      localLimits.set(Array.isArray(limitsData) ? limitsData.filter((l) => l.available !== false) : []);
    } finally {
      if (!ctrl.signal.aborted) loading.set(false);
    }
  };

  effect(() => {
    void activeServerId();
    void range();
    void loadUsage();
  });

  const rangeItems = (): readonly ToneSegmentedItem<UsageRangeKey>[] => [
    { value: "7", label: t("settings.usage.range7d"), testID: "usage-range-7d" },
    { value: "30", label: t("settings.usage.range30d"), testID: "usage-range-30d" },
    { value: "90", label: t("settings.usage.range90d"), testID: "usage-range-90d" },
  ];

  const totalTokens = () => {
    const s = summary();
    if (!s) return 0;
    return s.prompt_tokens + s.completion_tokens;
  };

  const maxDayTokens = () => {
    const days = summary()?.by_day ?? [];
    let max = 1;
    for (const d of days) {
      const sum = d.prompt_tokens + d.completion_tokens;
      if (sum > max) max = sum;
    }
    return max;
  };

  const maxProviderTokens = () => {
    const rows = summary()?.by_provider ?? [];
    let max = 1;
    for (const r of rows) {
      const sum = r.prompt_tokens + r.completion_tokens;
      if (sum > max) max = sum;
    }
    return max;
  };

  const hasUsage = () => Boolean(summary() && summary()!.total_requests > 0);

  const headerActions = (
    <>
      <ToneSegmented items={rangeItems()} value={range} accessibilityLabel={t("settings.usage.title")} onChange={(next) => range.set(next)} />
      <ToneButton variant="ghost" size="sm" label={t("common.refresh")} busy={loading()} testID="usage-refresh-btn" onPress={() => void loadUsage()} />
    </>
  );

  return (
    <View testID="provider-usage-subpane" class="gap-5">
      <SettingsPageHeader title={t("settings.usage.title")} actions={headerActions} />

      <If when={Boolean(errorMsg())}>
        <SettingsGroupCard class="px-4 py-2.5">
          <Text class="text-sm text-destructive">{errorMsg()}</Text>
        </SettingsGroupCard>
      </If>

      {/* KPI Strip */}
      <SettingsGroupCard class="flex-row">
        <View class="flex-1 px-4 py-3 border-r border-border gap-0.5">
          <Text class="text-sm text-ink-tertiary">{t("settings.usage.totalRequests")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums" testID="usage-total-requests">
            {String(summary()?.total_requests ?? 0)}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 border-r border-border gap-0.5">
          <Text class="text-sm text-ink-tertiary">{t("settings.usage.promptTokens")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums">
            {formatCompactTokens(summary()?.prompt_tokens ?? 0)}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 border-r border-border gap-0.5">
          <Text class="text-sm text-ink-tertiary">{t("settings.usage.completionTokens")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums">
            {formatCompactTokens(summary()?.completion_tokens ?? 0)}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 gap-0.5">
          <Text class="text-sm text-ink-tertiary">{t("settings.usage.totalTokens")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums" testID="usage-total-tokens">
            {formatCompactTokens(totalTokens())}
          </Text>
        </View>
      </SettingsGroupCard>

      <If
        when={hasUsage()}
        else={
          <SettingsGroupCard class="px-4 py-6 items-center">
            <Text class="text-base text-ink-tertiary">{t("settings.usage.empty")}</Text>
          </SettingsGroupCard>
        }
      >
        {/* By Provider */}
        <If when={(summary()?.by_provider?.length ?? 0) > 0}>
          <View class="gap-1.5">
            <Text class="text-sm font-medium text-ink-tertiary px-1">
              {t("settings.usage.byProvider")}
            </Text>
            <View style={G2} class="rounded-[12px] bg-surface overflow-hidden">
              <Each of={summary()?.by_provider ?? []} key={(r) => r.provider_id ?? r.provider_name}>
                {(row, idx) => {
                  const rowTokens = () => row().prompt_tokens + row().completion_tokens;
                  const pct = () => clampPct((rowTokens() / maxProviderTokens()) * 100);
                  return (
                    <View
                      class={`px-4 py-2.5 gap-1.5 ${idx() < (summary()?.by_provider?.length ?? 0) - 1 ? "border-b border-border" : ""}`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-base font-medium text-foreground truncate">
                          {row().provider_name}
                        </Text>
                        <Text class="text-sm text-ink-secondary tabular-nums shrink-0">
                          {`${row().requests} req · ${formatCompactTokens(rowTokens())} tok`}
                        </Text>
                      </View>
                      <View class="h-1.5 rounded-full bg-tint-field overflow-hidden">
                        <View
                          style={{ width: `${Math.max(4, pct())}%` }}
                          class="h-full rounded-full bg-cobalt"
                        />
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>

        {/* By Model */}
        <If when={(summary()?.by_model?.length ?? 0) > 0}>
          <View class="gap-1.5">
            <Text class="text-sm font-medium text-ink-tertiary px-1">
              {t("settings.usage.byModel")}
            </Text>
            <View style={G2} class="rounded-[12px] bg-surface overflow-hidden">
              <Each of={summary()?.by_model ?? []} key={(m) => m.model}>
                {(row, idx) => (
                  <View
                    class={`min-h-[42px] px-4 py-2 flex-row items-center justify-between gap-3 ${idx() < (summary()?.by_model?.length ?? 0) - 1 ? "border-b border-border" : ""}`}
                  >
                    <Text class="text-base font-mono text-foreground truncate flex-1">
                      {row().model}
                    </Text>
                    <Text class="text-sm text-ink-secondary tabular-nums shrink-0">
                      {`${row().requests} req · ${formatCompactTokens(row().prompt_tokens)} / ${formatCompactTokens(row().completion_tokens)}`}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* By Day Trend */}
        <If when={(summary()?.by_day?.length ?? 0) > 0}>
          <View class="gap-1.5">
            <Text class="text-sm font-medium text-ink-tertiary px-1">
              {t("settings.usage.byDay")}
            </Text>
            <View style={G2} class="rounded-[12px] bg-surface overflow-hidden">
              <Each of={(summary()?.by_day ?? []).slice(-14)} key={(d) => d.day}>
                {(row, idx) => {
                  const listLen = () => Math.min(14, summary()?.by_day.length ?? 0);
                  const sum = () => row().prompt_tokens + row().completion_tokens;
                  const pct = () => clampPct((sum() / maxDayTokens()) * 100);
                  return (
                    <View
                      class={`px-4 py-2 flex-row items-center gap-3 ${idx() < listLen() - 1 ? "border-b border-border" : ""}`}
                    >
                      <Text class="text-sm font-mono text-ink-secondary tabular-nums w-[96px] shrink-0">
                        {row().day}
                      </Text>
                      <View class="flex-1 h-1.5 rounded-full bg-tint-field overflow-hidden">
                        <View
                          style={{ width: `${Math.max(2, pct())}%` }}
                          class="h-full rounded-full bg-primary"
                        />
                      </View>
                      <Text class="text-sm text-ink-secondary tabular-nums w-[124px] text-right shrink-0">
                        {`${row().requests} · ${formatCompactTokens(sum())}`}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>
      </If>

      {/* Passive Local Edge Quota Bars — hidden when empty (ZC-22) */}
      <If when={localLimits().length > 0}>
        <View testID="usage-local-limits" class="gap-1.5">
          <Text class="text-sm font-medium text-ink-tertiary px-1">
            {t("settings.usage.localLimits")}
          </Text>
          <View style={G2} class="rounded-[12px] bg-surface overflow-hidden">
            <Each of={localLimits()} key={(l) => `${l.provider}:${l.profileId ?? ""}`}>
              {(limit, idx) => {
                const pct = () => {
                  if (typeof limit().utilizationPct === "number") {
                    return clampPct(limit().utilizationPct!);
                  }
                  if (limit().limitTokens && limit().limitTokens! > 0) {
                    return clampPct((limit().usedTokens / limit().limitTokens!) * 100);
                  }
                  return 0;
                };
                const barTone = () =>
                  pct() >= 90 ? "bg-destructive" : pct() >= 75 ? "bg-warning" : "bg-added";
                return (
                  <View
                    class={`px-4 py-3 gap-1.5 ${idx() < localLimits().length - 1 ? "border-b border-border" : ""}`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Text class="text-base font-medium text-foreground truncate">
                          {limit().provider}
                        </Text>
                        <If when={Boolean(limit().windowLabel)}>
                          <Text class="text-sm text-ink-tertiary">
                            {t("settings.usage.windowLabel", { window: limit().windowLabel ?? "" })}
                          </Text>
                        </If>
                        <If when={Boolean(limit().stale)}>
                          <ToneBadge label={t("settings.usage.staleBadge")} tone="warning" />
                        </If>
                      </View>
                      <Text class="text-sm font-mono text-ink-secondary tabular-nums shrink-0">
                        {limit().limitTokens
                          ? `${formatCompactTokens(limit().usedTokens)} / ${formatCompactTokens(limit().limitTokens!)} (${pct()}%)`
                          : `${pct()}%`}
                      </Text>
                    </View>
                    <View class="h-1.5 rounded-full bg-tint-field overflow-hidden">
                      <View
                        style={{ width: `${Math.max(2, pct())}%` }}
                        class={`h-full rounded-full ${barTone()}`}
                      />
                    </View>
                    <If when={Boolean(limit().resetAt)}>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {t("settings.usage.resetsAt", { time: limit().resetAt ?? "" })}
                      </Text>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}
