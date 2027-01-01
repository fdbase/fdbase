/**
 * MemoryGovernancePanel — M5 + E7 Governance & Observability Panel for MemoryView:
 * - Memory Driver switcher (Built-in PG17 / External MCP) with live health indicator
 * - Space SKILL.md policy selector (`memory-default-personal`, `memory-enterprise-strict`, custom)
 *   + read-only preview clearly displaying all 6 effective policy parameters
 * - Personal cross-space preference `opt-in` toggle (default OFF)
 * - Dream background consolidation run logs with single-round one-click `undo`
 * - E7 5 North Star metrics collapsible overview (`tabular-nums`)
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { t } from "../../lib/i18n";
import type {
  MemoryDriverKind,
  MemoryDriverStatus,
  MemoryDreamRun,
  MemoryMetricsSummary,
  MemoryStrategyPreset,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { formatShortDateTime } from "../workspace/workspaceData";

export interface MemoryGovernancePanelProps {
  driver: MemoryDriverStatus;
  switchingDriver: boolean;
  onSwitchDriver: (driver: MemoryDriverKind) => void;
  strategies: readonly MemoryStrategyPreset[];
  activeStrategySlug: string;
  switchingStrategy: boolean;
  onSelectStrategy: (slug: string) => void;
  personalOptIn: boolean;
  updatingOptIn: boolean;
  onTogglePersonalOptIn: (enabled: boolean) => void;
  dreamRuns: readonly MemoryDreamRun[];
  undoingRunId: string | null;
  onUndoDreamRun: (runId: string) => void;
  metrics: MemoryMetricsSummary;
}

const driverSegments = (): readonly ToneSegmentedItem<MemoryDriverKind>[] => [
  { value: "pg17_builtin", label: t("memory.gov.driverPg17"), testID: "memory-driver-pg17" },
  { value: "external_mcp", label: t("memory.gov.driverMcp"), testID: "memory-driver-mcp" },
];

export function MemoryGovernancePanel(props: MemoryGovernancePanelProps): JSX.Element {
  const metricsExpanded = signal<boolean>(false);
  const previewSkillExpanded = signal<boolean>(false);

  const activeStrategy = (): MemoryStrategyPreset =>
    props.strategies.find((s) => s.slug === props.activeStrategySlug) ?? props.strategies[0];

  const strategySelectItems = (): SelectItem[] =>
    props.strategies.map((s) => ({
      value: s.slug,
      title: `${s.slug}${s.label ? ` · ${s.label}` : ""}`,
    }));

  const currentDriverSignal = () => props.driver.driver;

  return (
    <View
      testID="memory-governance-panel"
      class="px-6 py-3.5 border-b border-border bg-surface gap-3"
    >
      {/* Row 1: Memory Driver Switcher + Personal Cross-Space Preference Opt-In */}
      <View class="flex-row items-center justify-between gap-4 flex-wrap">
        <View class="flex-row items-center gap-2.5 flex-wrap">
          <Text class="text-xs font-semibold text-foreground">{t("memory.gov.driverTitle")}</Text>
          <ToneSegmented
            items={driverSegments()}
            value={currentDriverSignal}
            accessibilityLabel={t("memory.gov.driverTitle")}
            onChange={(next) => {
              if (!props.switchingDriver) props.onSwitchDriver(next);
            }}
          />
          <View
            testID="memory-driver-health"
            class="flex-row items-center gap-1.5 px-2 py-0.5 rounded-full bg-tint-field"
          >
            <View
              class={`w-1.5 h-1.5 rounded-full ${
                props.driver.healthy
                  ? "bg-added"
                  : props.driver.degraded || props.driver.mode === "offline_degraded"
                    ? "bg-attention"
                    : "bg-destructive"
              }`}
            />
            <Text class="text-xs text-ink-secondary">
              {props.driver.healthy ? t("memory.gov.healthy") : t("memory.gov.unhealthy")}
            </Text>
            <If when={Boolean(props.driver.degraded || props.driver.mode === "offline_degraded")}>
              <Text
                testID="memory-driver-degraded-badge"
                class="text-[11px] font-mono text-attention"
              >
                {props.driver.provider === "noop" ? "离线降级 · Noop" : "离线降级"}
              </Text>
            </If>
            <If when={typeof props.driver.latency_ms === "number"}>
              <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                {`${props.driver.latency_ms}ms`}
              </Text>
            </If>
          </View>
        </View>

        {/* Personal Preference Cross-Space Opt-In */}
        <View
          testID="memory-optin-row"
          class="flex-row items-center gap-2.5 rounded-[10px] bg-panel border border-border px-3 py-1.5"
        >
          <View class="gap-0.5 max-w-[340px]">
            <Text class="text-xs font-medium text-foreground">{t("memory.gov.optInTitle")}</Text>
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.optInDesc")}</Text>
          </View>
          <ToneSwitch
            checked={props.personalOptIn}
            disabled={props.updatingOptIn}
            size="sm"
            accessibilityLabel={t("memory.gov.optInTitle")}
            testID="memory-personal-optin-switch"
            onChange={(checked) => props.onTogglePersonalOptIn(checked)}
          />
        </View>
      </View>

      {/* Row 2: Space Bound SKILL.md Policy Selector & 6-Param Read-Only Preview */}
      <View
        style={G2}
        testID="memory-strategy-panel"
        class="rounded-[12px] bg-panel border border-border px-3.5 py-3 gap-2.5"
      >
        <View class="flex-row items-center justify-between gap-3 flex-wrap">
          <View class="flex-row items-center gap-2 flex-1 min-w-[240px]">
            <Text class="text-xs font-semibold text-foreground shrink-0">
              {t("memory.gov.strategyTitle")}
            </Text>
            <View class="w-[260px]">
              <StyledSelect
                items={strategySelectItems()}
                value={props.activeStrategySlug}
                accessibilityLabel={t("memory.gov.strategyTitle")}
                testID="memory-strategy-select"
                onChange={(val) => {
                  if (val && !props.switchingStrategy) props.onSelectStrategy(val);
                }}
              />
            </View>
          </View>

          <ToneButton
            label={previewSkillExpanded() ? "收起 SKILL.md" : "预览 SKILL.md"}
            variant="ghost"
            size="sm"
            testID="memory-strategy-raw-toggle"
            onPress={() => previewSkillExpanded.update((v) => !v)}
          />
        </View>

        {/* 6 Effective Policy Parameters Read-Only Grid */}
        <View testID="memory-policy-params" class="flex-row items-center gap-2 flex-wrap">
          <View class="rounded-[8px] bg-tint-field px-2.5 py-1 flex-row items-center gap-1.5">
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.paramHotCap")}</Text>
            <Text class="text-xs font-mono font-medium text-foreground tabular-nums">
              {`${activeStrategy().policy.hot_token_cap} tok`}
            </Text>
          </View>
          <View class="rounded-[8px] bg-tint-field px-2.5 py-1 flex-row items-center gap-1.5">
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.paramAutoDream")}</Text>
            <Text class="text-xs font-mono font-medium text-foreground">
              {activeStrategy().policy.auto_dream ? "true" : "false"}
            </Text>
          </View>
          <View class="rounded-[8px] bg-tint-field px-2.5 py-1 flex-row items-center gap-1.5">
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.paramWriteMode")}</Text>
            <Text class="text-xs font-mono font-medium text-foreground">
              {activeStrategy().policy.write_mode}
            </Text>
          </View>
          <View class="rounded-[8px] bg-tint-field px-2.5 py-1 flex-row items-center gap-1.5">
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.paramRetention")}</Text>
            <Text class="text-xs font-mono font-medium text-foreground tabular-nums">
              {`${activeStrategy().policy.retention_days}d`}
            </Text>
          </View>
          <View class="rounded-[8px] bg-tint-field px-2.5 py-1 flex-row items-center gap-1.5">
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.paramRedact")}</Text>
            <Text class="text-xs font-mono font-medium text-foreground">
              {activeStrategy().policy.redact_mode}
            </Text>
          </View>
          <View class="rounded-[8px] bg-tint-field px-2.5 py-1 flex-row items-center gap-1.5">
            <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.paramKinds")}</Text>
            <Text class="text-xs font-mono font-medium text-foreground">
              {activeStrategy().policy.allowed_kinds.join(", ")}
            </Text>
          </View>
        </View>

        <If when={previewSkillExpanded()}>
          <View
            testID="memory-strategy-markdown-preview"
            style={G2}
            class="rounded-[8px] bg-code-bg border border-border px-3 py-2"
          >
            <Text class="text-xs font-mono text-foreground">{activeStrategy().skill_markdown}</Text>
          </View>
        </If>
      </View>

      {/* Row 3: Dream Background Consolidation Run Logs + One-Click Undo */}
      <View
        style={G2}
        testID="memory-dream-runs-panel"
        class="rounded-[12px] bg-panel border border-border px-3.5 py-2.5 gap-2"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-semibold text-foreground">{t("memory.gov.dreamTitle")}</Text>
          <Text class="text-[11px] text-ink-tertiary tabular-nums">
            {`${props.dreamRuns.length} 轮`}
          </Text>
        </View>
        <If
          when={props.dreamRuns.length > 0}
          else={
            <Text class="text-xs text-ink-tertiary">{t("memory.gov.dreamEmpty")}</Text>
          }
        >
          <View class="gap-1.5">
            <Each of={props.dreamRuns} key={(r) => r.id}>
              {(run) => {
                const isUndone = () => Boolean(run().undo_applied_at) || run().status === "undone";
                const canUndo = () => !isUndone() && run().status === "completed";
                return (
                  <View
                    testID={`memory-dream-run-${run().id}`}
                    class="flex-row items-center justify-between gap-2 rounded-[8px] bg-tint-field px-2.5 py-1.5"
                  >
                    <View class="flex-row items-center gap-2 flex-wrap flex-1 min-w-0">
                      <ToneBadge
                        label={
                          isUndone()
                            ? t("memory.gov.dreamUndone")
                            : run().status === "tripped"
                              ? "熔断"
                              : run().status === "pending_hitl"
                                ? "待审批"
                                : "已完成"
                        }
                        tone={
                          isUndone()
                            ? "neutral"
                            : run().status === "tripped"
                              ? "danger"
                              : run().status === "pending_hitl"
                                ? "warning"
                                : "success"
                        }
                      />
                      <Text class="text-xs text-foreground truncate">{run().trigger_reason}</Text>
                      <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                        {`+${run().added_count} ~${run().updated_count} -${run().retired_count}`}
                      </Text>
                      <If when={Boolean(run().circuit_breaker_reason)}>
                        <Text class="text-[11px] text-destructive">
                          {run().circuit_breaker_reason ?? ""}
                        </Text>
                      </If>
                    </View>
                    <View class="flex-row items-center gap-2 shrink-0">
                      <Text class="text-[11px] text-ink-tertiary tabular-nums">
                        {formatShortDateTime(run().created_at)}
                      </Text>
                      <If when={canUndo()}>
                        <ToneButton
                          label={t("memory.gov.dreamUndo")}
                          variant="ghost"
                          size="sm"
                          busy={props.undoingRunId === run().id}
                          disabled={props.undoingRunId !== null}
                          testID={`memory-dream-undo-${run().id}`}
                          onPress={() => props.onUndoDreamRun(run().id)}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* Row 4: E7 5 North Star Metrics Collapsible Overview */}
      <View
        style={G2}
        testID="memory-e7-metrics-panel"
        class="rounded-[12px] bg-panel border border-border px-3.5 py-2 gap-2"
      >
        <Button
          testID="memory-e7-metrics-toggle"
          style={MOTION.hover}
          class="w-full flex-row items-center justify-between gap-2 py-0.5"
          onPress={() => metricsExpanded.update((v) => !v)}
        >
          <Text class="text-xs font-semibold text-foreground">{t("memory.gov.metricsTitle")}</Text>
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
              {`${props.metrics.hot_tokens_used}/${props.metrics.hot_token_cap} tok · ${props.metrics.prompt_cache_hit_rate_pct}% cache`}
            </Text>
            <ToneIcon
              name={metricsExpanded() ? "chevron-down" : "chevron-right"}
              size={12}
              class="tint-ink-tertiary"
            />
          </View>
        </Button>

        <If when={metricsExpanded()}>
          <View testID="memory-e7-metrics-grid" class="flex-row items-stretch gap-2 flex-wrap pt-1">
            <View class="flex-1 min-w-[120px] rounded-[8px] bg-tint-field px-2.5 py-2 gap-0.5">
              <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.metricRecall")}</Text>
              <Text class="text-sm font-semibold text-foreground tabular-nums">
                {`${props.metrics.recall_hit_rate_pct}%`}
              </Text>
            </View>
            <View class="flex-1 min-w-[120px] rounded-[8px] bg-tint-field px-2.5 py-2 gap-0.5">
              <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.metricFalseReject")}</Text>
              <Text class="text-sm font-semibold text-foreground tabular-nums">
                {`${props.metrics.write_false_reject_rate_pct}%`}
              </Text>
            </View>
            <View class="flex-1 min-w-[120px] rounded-[8px] bg-tint-field px-2.5 py-2 gap-0.5">
              <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.metricHotWater")}</Text>
              <Text class="text-sm font-semibold text-foreground tabular-nums">
                {`${props.metrics.hot_utilization_pct}%`}
              </Text>
            </View>
            <View class="flex-1 min-w-[120px] rounded-[8px] bg-tint-field px-2.5 py-2 gap-0.5">
              <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.metricCacheHit")}</Text>
              <Text class="text-sm font-semibold text-foreground tabular-nums">
                {`${props.metrics.prompt_cache_hit_rate_pct}%`}
              </Text>
            </View>
            <View class="flex-1 min-w-[120px] rounded-[8px] bg-tint-field px-2.5 py-2 gap-0.5">
              <Text class="text-[11px] text-ink-tertiary">{t("memory.gov.metricDreamAdopt")}</Text>
              <Text class="text-sm font-semibold text-foreground tabular-nums">
                {`${props.metrics.dream_adoption_rate_pct}%`}
              </Text>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
