/**
 * ProviderUsageSubpane — Instance-scoped PG17 usage ledger (by model, by provider, by day)
 * paired with passive local Edge `usageLimits` quota bars (ZC-22).
 * Empty local quotas are cleanly hidden (never renders empty placeholder quota cards).
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId, pushToast } from "../../lib/store";
import type {
  FetchedModelInfo,
  ModelRoleAssignments,
  ModelRoleKind,
  ProviderSummary,
  UsageLimitSnapshot,
  UsageSummary,
} from "../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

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

  return (
    <View testID="provider-usage-subpane" class="gap-4">
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <Text class="text-lg font-semibold text-foreground">{t("settings.usage.title")}</Text>
        <View class="flex-row items-center gap-2">
          <ToneSegmented
            items={rangeItems()}
            value={range}
            accessibilityLabel={t("settings.usage.title")}
            onChange={(next) => range.set(next)}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("common.refresh")}
            busy={loading()}
            testID="usage-refresh-btn"
            onPress={() => void loadUsage()}
          />
        </View>
      </View>

      <If when={Boolean(errorMsg())}>
        <View style={G2} class="rounded-[12px] bg-surface px-4 py-2.5">
          <Text class="text-xs text-destructive">{errorMsg()}</Text>
        </View>
      </If>

      {/* KPI Strip */}
      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden flex-row">
        <View class="flex-1 px-4 py-3 border-r border-border gap-0.5">
          <Text class="text-xs text-ink-tertiary">{t("settings.usage.totalRequests")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums" testID="usage-total-requests">
            {String(summary()?.total_requests ?? 0)}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 border-r border-border gap-0.5">
          <Text class="text-xs text-ink-tertiary">{t("settings.usage.promptTokens")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums">
            {formatCompactTokens(summary()?.prompt_tokens ?? 0)}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 border-r border-border gap-0.5">
          <Text class="text-xs text-ink-tertiary">{t("settings.usage.completionTokens")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums">
            {formatCompactTokens(summary()?.completion_tokens ?? 0)}
          </Text>
        </View>
        <View class="flex-1 px-4 py-3 gap-0.5">
          <Text class="text-xs text-ink-tertiary">{t("settings.usage.totalTokens")}</Text>
          <Text class="text-lg font-semibold text-foreground tabular-nums" testID="usage-total-tokens">
            {formatCompactTokens(totalTokens())}
          </Text>
        </View>
      </View>

      <If
        when={hasUsage()}
        else={
          <View style={G2} class="rounded-[16px] bg-surface px-4 py-6 items-center">
            <Text class="text-sm text-ink-tertiary">{t("settings.usage.empty")}</Text>
          </View>
        }
      >
        {/* By Provider */}
        <If when={(summary()?.by_provider.length ?? 0) > 0}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-ink-tertiary px-1">
              {t("settings.usage.byProvider")}
            </Text>
            <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
              <Each of={summary()?.by_provider ?? []} key={(r) => r.provider_id ?? r.provider_name}>
                {(row, idx) => {
                  const rowTokens = () => row().prompt_tokens + row().completion_tokens;
                  const pct = () => clampPct((rowTokens() / maxProviderTokens()) * 100);
                  return (
                    <View
                      class={`px-4 py-2.5 gap-1.5 ${idx() < (summary()?.by_provider.length ?? 0) - 1 ? "border-b border-border" : ""}`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-sm font-medium text-foreground truncate">
                          {row().provider_name}
                        </Text>
                        <Text class="text-xs text-ink-secondary tabular-nums shrink-0">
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
        <If when={(summary()?.by_model.length ?? 0) > 0}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-ink-tertiary px-1">
              {t("settings.usage.byModel")}
            </Text>
            <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
              <Each of={summary()?.by_model ?? []} key={(m) => m.model}>
                {(row, idx) => (
                  <View
                    class={`min-h-[42px] px-4 py-2 flex-row items-center justify-between gap-3 ${idx() < (summary()?.by_model.length ?? 0) - 1 ? "border-b border-border" : ""}`}
                  >
                    <Text class="text-sm font-mono text-foreground truncate flex-1">
                      {row().model}
                    </Text>
                    <Text class="text-xs text-ink-secondary tabular-nums shrink-0">
                      {`${row().requests} req · ${formatCompactTokens(row().prompt_tokens)} / ${formatCompactTokens(row().completion_tokens)}`}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* By Day Trend */}
        <If when={(summary()?.by_day.length ?? 0) > 0}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-ink-tertiary px-1">
              {t("settings.usage.byDay")}
            </Text>
            <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
              <Each of={(summary()?.by_day ?? []).slice(-14)} key={(d) => d.day}>
                {(row, idx) => {
                  const listLen = () => Math.min(14, summary()?.by_day.length ?? 0);
                  const sum = () => row().prompt_tokens + row().completion_tokens;
                  const pct = () => clampPct((sum() / maxDayTokens()) * 100);
                  return (
                    <View
                      class={`px-4 py-2 flex-row items-center gap-3 ${idx() < listLen() - 1 ? "border-b border-border" : ""}`}
                    >
                      <Text class="text-xs font-mono text-ink-secondary tabular-nums w-[86px] shrink-0">
                        {row().day}
                      </Text>
                      <View class="flex-1 h-1.5 rounded-full bg-tint-field overflow-hidden">
                        <View
                          style={{ width: `${Math.max(2, pct())}%` }}
                          class="h-full rounded-full bg-primary"
                        />
                      </View>
                      <Text class="text-xs text-ink-secondary tabular-nums w-[112px] text-right shrink-0">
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
          <Text class="text-xs font-medium text-ink-tertiary px-1">
            {t("settings.usage.localLimits")}
          </Text>
          <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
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
                        <Text class="text-sm font-medium text-foreground truncate">
                          {limit().provider}
                        </Text>
                        <If when={Boolean(limit().windowLabel)}>
                          <Text class="text-xs text-ink-tertiary">
                            {t("settings.usage.windowLabel", { window: limit().windowLabel ?? "" })}
                          </Text>
                        </If>
                        <If when={Boolean(limit().stale)}>
                          <ToneBadge label={t("settings.usage.staleBadge")} tone="warning" />
                        </If>
                      </View>
                      <Text class="text-xs font-mono text-ink-secondary tabular-nums shrink-0">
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

const MODEL_ROLE_KEYS: readonly ModelRoleKind[] = ["default", "title", "compact", "subagent"];
const ROLE_EFFORT_OPTIONS = ["", "off", "low", "medium", "high", "auto"] as const;

export interface ModelRolesCardProps {
  providers: ProviderSummary[];
  assignments: ModelRoleAssignments;
  readOnly?: boolean;
  onChange: (next: ModelRoleAssignments) => void;
  onSaved?: (next: ModelRoleAssignments) => void;
}

/** Role-based model routing card (`default`/`title`/`compact`/`subagent`) via `/api/v1/settings` (ZC-22). */
export function ModelRolesCard(props: ModelRolesCardProps): JSX.Element {
  const saving = signal(false);

  const enabledProviderItems = (): SelectItem[] => [
    { value: "", title: t("settings.modelRoles.followDefault") },
    ...props.providers
      .filter((p) => p.enabled)
      .map((p) => ({ value: p.id, title: p.name })),
  ];

  const modelsForProvider = (providerId?: string | null): SelectItem[] => {
    const prov = props.providers.find((p) => p.id === providerId);
    const list = prov
      ? Array.from(new Set([prov.default_model, ...(prov.models ?? [])].filter(Boolean)))
      : [];
    return [
      { value: "", title: t("settings.modelRoles.followDefault") },
      ...list.map((m) => ({ value: m, title: m })),
    ];
  };

  const effortItems = (): SelectItem[] =>
    ROLE_EFFORT_OPTIONS.map((lvl) => ({
      value: lvl,
      title: lvl ? t(`agent.effort.${lvl}` as MessageKey) : t("settings.modelRoles.followDefault"),
    }));

  const handleSave = async () => {
    if (props.readOnly) return;
    saving.set(true);
    try {
      const updated = await apiClient.updateSystemSettings({ model_roles: props.assignments });
      const next = { ...(updated.model_roles ?? {}) };
      props.onChange(next);
      props.onSaved?.(next);
      pushToast({ title: t("settings.modelRoles.savedToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: t("settings.modelRoles.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      saving.set(false);
    }
  };

  return (
    <View
      testID="model-roles-card"
      class={`gap-2.5 ${settingsHighlightAnchor() === "model-roles" ? "outline-2 outline-ring rounded-[16px] p-1" : ""}`}
    >
      <View class="flex-row items-center justify-between gap-2 px-1">
        <View class="flex-1 gap-0.5">
          <Text class="text-sm font-semibold text-foreground">
            {t("settings.modelRoles.title")}
          </Text>
          <Text class="text-xs text-ink-tertiary">{t("settings.modelRoles.desc")}</Text>
        </View>
        <If when={!props.readOnly}>
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("settings.modelRoles.save")}
            busy={saving()}
            testID="model-roles-save-btn"
            onPress={() => void handleSave()}
          />
        </If>
      </View>

      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        <View
          testID="model-roles-col-headers"
          class="px-4 py-2 border-b border-border bg-tint-group/40 flex-row items-center gap-2"
        >
          <Text class="flex-1 min-w-[160px] text-xs font-medium text-ink-tertiary">
            {t("settings.modelRoles.colProvider")}
          </Text>
          <Text class="flex-1 min-w-[160px] text-xs font-medium text-ink-tertiary">
            {t("settings.modelRoles.colModel")}
          </Text>
          <Text class="w-[128px] text-xs font-medium text-ink-tertiary">
            {t("settings.modelRoles.colEffort")}
          </Text>
        </View>
        <Each of={[...MODEL_ROLE_KEYS]} key={(r) => r}>
          {(role, idx) => {
            const target = () => props.assignments[role()] ?? {};
            return (
              <View
                class={`px-4 py-3 gap-2 ${idx() < MODEL_ROLE_KEYS.length - 1 ? "border-b border-border" : ""}`}
              >
                <Text class="text-sm font-medium text-foreground">
                  {t(`settings.modelRoles.role.${role()}` as MessageKey)}
                </Text>
                <View class="flex-row gap-2 flex-wrap">
                  <StyledSelect
                    items={enabledProviderItems()}
                    value={target().provider_id ?? ""}
                    placeholder={t("settings.modelRoles.providerPlaceholder")}
                    class="flex-1 min-w-[160px]"
                    testID={`model-role-provider-${role()}`}
                    onChange={(val) => {
                      if (props.readOnly) return;
                      const prov = props.providers.find((p) => p.id === val);
                      props.onChange({
                        ...props.assignments,
                        [role()]: val
                          ? {
                              provider_id: val,
                              model: prov?.default_model ?? null,
                              reasoning_effort: props.assignments[role()]?.reasoning_effort ?? null,
                            }
                          : null,
                      });
                    }}
                  />
                  <StyledSelect
                    items={modelsForProvider(target().provider_id)}
                    value={target().model ?? ""}
                    placeholder={t("settings.modelRoles.modelPlaceholder")}
                    class="flex-1 min-w-[160px]"
                    testID={`model-role-model-${role()}`}
                    onChange={(val) => {
                      if (props.readOnly) return;
                      props.onChange({
                        ...props.assignments,
                        [role()]: { ...(props.assignments[role()] ?? {}), model: val || null },
                      });
                    }}
                  />
                  <StyledSelect
                    items={effortItems()}
                    value={target().reasoning_effort ?? ""}
                    placeholder={t("settings.modelRoles.effortPlaceholder")}
                    class="w-[128px]"
                    testID={`model-role-effort-${role()}`}
                    onChange={(val) => {
                      if (props.readOnly) return;
                      props.onChange({
                        ...props.assignments,
                        [role()]: {
                          ...(props.assignments[role()] ?? {}),
                          reasoning_effort: val || null,
                        },
                      });
                    }}
                  />
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

export interface FetchedModelsPickerProps {
  models: FetchedModelInfo[];
  selected: string[];
  search: string;
  onSearchChange: (q: string) => void;
  onToggle: (id: string) => void;
  onApply: () => void;
  onClose: () => void;
}

/** Searchable multi-select upstream `/models` picker (ZC-10). */
export function FetchedModelsPicker(props: FetchedModelsPickerProps): JSX.Element {
  const filtered = () => {
    const q = props.search.trim().toLowerCase();
    return q
      ? props.models.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            (m.display_name ?? "").toLowerCase().includes(q) ||
            (m.owned_by ?? "").toLowerCase().includes(q),
        )
      : props.models;
  };

  return (
    <View style={G2} class="rounded-[12px] bg-background border border-border p-3 gap-2">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs font-medium text-foreground">
          {t("settings.providers.selectFetchedModels")}
        </Text>
        <ToneButton variant="ghost" size="sm" label={t("common.close")} onPress={props.onClose} />
      </View>
      <ToneInput
        value={props.search}
        placeholder={t("agent.model.searchPlaceholder")}
        testID="provider-fetched-search"
        onCommittedChange={props.onSearchChange}
      />
      <View class="max-h-[168px] gap-1 overflow-hidden">
        <Each of={filtered().slice(0, 30)} key={(m) => m.id}>
          {(item) => {
            const checked = () => props.selected.includes(item().id);
            return (
              <Button
                testID={`fetched-model-row-${item().id}`}
                onPress={() => props.onToggle(item().id)}
                class={`h-7 px-2 rounded-sm flex-row items-center justify-between ${checked() ? "bg-tint-strong" : "hover:bg-tint-field"}`}
              >
                <Text class="text-xs font-mono text-foreground truncate flex-1">{item().id}</Text>
                <If when={checked()}>
                  <ToneIcon name="check" size={13} class="tint-cobalt" />
                </If>
              </Button>
            );
          }}
        </Each>
      </View>
      <View class="flex-row justify-end">
        <ToneButton
          variant="primary"
          size="sm"
          label={t("settings.providers.applySelectedModels", {
            count: String(props.selected.length),
          })}
          disabled={props.selected.length === 0}
          testID="provider-apply-fetched-btn"
          onPress={props.onApply}
        />
      </View>
    </View>
  );
}

export interface ProviderAdvancedFieldsProps {
  isDefault: boolean;
  sortOrder: string;
  extraHeaders: string;
  extraBody: string;
  headersError: string | null;
  bodyError: string | null;
  readOnly?: boolean;
  onIsDefaultChange: (val: boolean) => void;
  onSortOrderChange: (val: string) => void;
  onExtraHeadersChange: (val: string) => void;
  onExtraBodyChange: (val: string) => void;
}

/** Collapsible provider advanced fields (`is_default`, `sort_order`, `extra_headers`, `extra_body`) (ZC-20). */
export function ProviderAdvancedFields(props: ProviderAdvancedFieldsProps): JSX.Element {
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2">
          <ToneSwitch
            size="sm"
            checked={props.isDefault}
            disabled={props.readOnly}
            accessibilityLabel={t("settings.providers.setDefault")}
            testID="provider-form-default-switch"
            onChange={props.onIsDefaultChange}
          />
          <Text class="text-sm text-foreground">{t("settings.providers.setDefault")}</Text>
        </View>
        <ToneInput
          label={t("settings.providers.sortOrderLabel")}
          value={props.sortOrder}
          readonly={props.readOnly}
          class="w-[120px]"
          onChange={props.onSortOrderChange}
        />
      </View>
      <ToneInput
        label={t("settings.providers.extraHeaders")}
        value={props.extraHeaders}
        placeholder={t("settings.providers.extraHeadersPlaceholder")}
        multiline={true}
        readonly={props.readOnly}
        error={props.headersError}
        inputClass="min-h-[64px] font-mono text-xs"
        testID="provider-form-extra-headers"
        onChange={props.onExtraHeadersChange}
      />
      <ToneInput
        label={t("settings.providers.extraBody")}
        value={props.extraBody}
        placeholder={t("settings.providers.extraBodyPlaceholder")}
        multiline={true}
        readonly={props.readOnly}
        error={props.bodyError}
        inputClass="min-h-[64px] font-mono text-xs"
        testID="provider-form-extra-body"
        onChange={props.onExtraBodyChange}
      />
    </View>
  );
}
