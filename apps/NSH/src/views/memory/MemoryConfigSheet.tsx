/**
 * MemoryConfigSheet — Right ToneSheet drawer for MemoryHub provider & strategy configuration,
 * hot-layer token budget optimizer (one-click demote to cold_note), and ADR-0006 local
 * Harness memory isolation status panel.
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type {
  MemoryDriverKind,
  MemoryEntry,
  MemoryProviderConfig,
  UpdateMemoryProviderConfigRequest,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSheet,
} from "../../ui";
import {
  DEFAULT_HOT_TOKEN_CAP,
  DEFAULT_INDEX_TOKEN_CAP,
  type HotBudgetSummary,
} from "./memoryModel";

export interface MemoryConfigSheetProps {
  open: boolean;
  config: MemoryProviderConfig;
  budget: HotBudgetSummary;
  saving: boolean;
  busyDemoteId?: string | null;
  onClose: () => void;
  onSave: (req: UpdateMemoryProviderConfigRequest) => void;
  onDemoteEntry: (entry: MemoryEntry) => void;
}

const MIN_TOKEN_CAP = 200;
const MAX_TOKEN_CAP = 20000;

const STRATEGY_PRESETS: readonly string[] = ["memory-default", "strict-compliance"];

interface HarnessIsolationSpec {
  id: string;
  name: string;
  statusKey: MessageKey;
  tone: ToneBadgeTone;
  descKey: MessageKey;
}

const HARNESS_ISOLATION_SPECS: readonly HarnessIsolationSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    statusKey: "memory.config.harnessManaged",
    tone: "success",
    descKey: "memory.config.harnessClaude",
  },
  {
    id: "copilot",
    name: "Copilot / CodeBuddy",
    statusKey: "memory.config.harnessManaged",
    tone: "success",
    descKey: "memory.config.harnessCopilot",
  },
  {
    id: "qwen",
    name: "Qwen Code",
    statusKey: "memory.config.harnessManaged",
    tone: "success",
    descKey: "memory.config.harnessQwen",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    statusKey: "memory.config.harnessShared",
    tone: "warning",
    descKey: "memory.config.harnessGemini",
  },
];

const driverSegments = (): readonly ToneSegmentedItem<MemoryDriverKind>[] => [
  {
    value: "builtin.space",
    label: t("memory.config.driverBuiltin"),
    testID: "memory-config-driver-builtin",
  },
  {
    value: "mcp",
    label: t("memory.config.driverMcp"),
    testID: "memory-config-driver-mcp",
  },
];

function clampTokenCap(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Math.min(MAX_TOKEN_CAP, Math.max(MIN_TOKEN_CAP, Math.round(fallback)));
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) {
    return Math.min(MAX_TOKEN_CAP, Math.max(MIN_TOKEN_CAP, Math.round(fallback)));
  }
  return Math.min(MAX_TOKEN_CAP, Math.max(MIN_TOKEN_CAP, parsed));
}

function truncatePreview(entry: MemoryEntry): string {
  const raw = (entry.summary_line?.trim() || entry.content.trim()).replace(/\s+/g, " ");
  return raw.length > 72 ? `${raw.slice(0, 72)}…` : raw;
}

export function MemoryConfigSheet(props: MemoryConfigSheetProps): JSX.Element {
  // Independent per-field signals to prevent ToneInput jitter
  const draftDriver = signal<MemoryDriverKind>("builtin.space");
  const draftMcpServerId = signal<string>("");
  const draftStrategySlug = signal<string>("memory-default");
  const draftHotCap = signal<string>(String(DEFAULT_HOT_TOKEN_CAP));
  const draftIndexCap = signal<string>(String(DEFAULT_INDEX_TOKEN_CAP));

  let wasOpen = false;
  let lastConfigKey = "";

  effect(() => {
    const isOpen = props.open;
    const cfg = props.config;
    const cfgKey = `${cfg.space_id}:${cfg.memory_rev}:${cfg.active_driver}:${cfg.hot_token_cap}:${cfg.index_token_cap}:${cfg.strategy_skill_slug}:${cfg.mcp_server_id ?? ""}`;

    if (isOpen && (!wasOpen || lastConfigKey !== cfgKey)) {
      wasOpen = true;
      lastConfigKey = cfgKey;
      void Promise.resolve().then(() => {
        draftDriver.set(cfg.active_driver ?? "builtin.space");
        draftMcpServerId.set(cfg.mcp_server_id ?? "");
        draftStrategySlug.set(cfg.strategy_skill_slug || "memory-default");
        draftHotCap.set(String(cfg.hot_token_cap || DEFAULT_HOT_TOKEN_CAP));
        draftIndexCap.set(String(cfg.index_token_cap || DEFAULT_INDEX_TOKEN_CAP));
      });
    } else if (!isOpen && wasOpen) {
      wasOpen = false;
      lastConfigKey = "";
    }
  });

  const budgetTone = computed<ToneBadgeTone>(() => {
    const status = props.budget.status;
    if (status === "over_hard") return "danger";
    if (status === "over_soft" || status === "warning") return "warning";
    return "success";
  });

  const handleSave = () => {
    const nextDriver = draftDriver();
    const hotCap = clampTokenCap(
      draftHotCap(),
      props.config.hot_token_cap || DEFAULT_HOT_TOKEN_CAP,
    );
    const indexCap = clampTokenCap(
      draftIndexCap(),
      props.config.index_token_cap || DEFAULT_INDEX_TOKEN_CAP,
    );
    draftHotCap.set(String(hotCap));
    draftIndexCap.set(String(indexCap));

    const strategySlug = draftStrategySlug().trim() || "memory-default";
    const mcpId = draftMcpServerId().trim();

    props.onSave({
      active_driver: nextDriver,
      mcp_server_id: nextDriver === "mcp" ? mcpId || null : null,
      strategy_skill_slug: strategySlug,
      hot_token_cap: hotCap,
      index_token_cap: indexCap,
    });
  };

  return (
    <ToneSheet
      open={props.open}
      side="right"
      widthClass="w-[460px]"
      title={t("memory.config.title")}
      subtitle={t("memory.config.subtitle")}
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2">
          <ToneButton
            label={t("common.cancel")}
            variant="ghost"
            disabled={props.saving}
            onPress={props.onClose}
          />
          <ToneButton
            label={t("common.save")}
            variant="primary"
            busy={props.saving}
            testID="memory-config-save-btn"
            onPress={handleSave}
          />
        </View>
      }
    >
      <View class="gap-4" testID="memory-config-sheet">
        {/* Section 1: Storage & Recall Driver */}
        <View style={G2} class="rounded-[12px] bg-surface border border-border p-3.5 gap-3">
          <Text class="text-base font-semibold text-foreground">
            {t("memory.config.driverLabel")}
          </Text>
          <ToneSegmented
            items={driverSegments()}
            value={draftDriver}
            size="sm"
            accessibilityLabel={t("memory.config.driverLabel")}
            onChange={(val) => draftDriver.set(val)}
          />
          <If when={draftDriver() === "mcp"}>
            <ToneInput
              label={t("memory.config.mcpServerLabel")}
              value={draftMcpServerId()}
              placeholder={t("memory.config.mcpServerPlaceholder")}
              testID="memory-config-mcp-input"
              onChange={(v) => draftMcpServerId.set(v)}
            />
          </If>
        </View>

        {/* Section 2: SKILL.md Strategy & Token Caps */}
        <View style={G2} class="rounded-[12px] bg-surface border border-border p-3.5 gap-3">
          <View class="gap-1.5">
            <ToneInput
              label={t("memory.config.strategyLabel")}
              value={draftStrategySlug()}
              placeholder={t("memory.config.strategyPlaceholder")}
              testID="memory-config-strategy-input"
              onChange={(v) => draftStrategySlug.set(v)}
            />
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <Each of={STRATEGY_PRESETS} key={(slug) => slug}>
                {(slug) => {
                  const isActive = () => draftStrategySlug().trim() === slug();
                  return (
                    <Button
                      style={{ ...G2, ...MOTION.press }}
                      accessibilityLabel={slug()}
                      class={`min-h-7 px-2.5 py-1 rounded-full border focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] ${
                        isActive()
                          ? "bg-cobalt/12 border-cobalt/30"
                          : "bg-tint-field border-border hover:bg-tint-strong"
                      }`}
                      onPress={() => draftStrategySlug.set(slug())}
                    >
                      <Text
                        class={`text-sm font-mono ${
                          isActive() ? "text-cobalt font-medium" : "text-ink-secondary"
                        }`}
                      >
                        {slug()}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>

          <View class="flex-row items-start gap-2.5">
            <ToneInput
              class="flex-1"
              label={t("memory.config.hotCapLabel")}
              value={draftHotCap()}
              placeholder={String(DEFAULT_HOT_TOKEN_CAP)}
              testID="memory-config-hot-cap-input"
              inputClass="font-mono tabular-nums"
              onChange={(v) => draftHotCap.set(v)}
            />
            <ToneInput
              class="flex-1"
              label={t("memory.config.indexCapLabel")}
              value={draftIndexCap()}
              placeholder={String(DEFAULT_INDEX_TOKEN_CAP)}
              testID="memory-config-index-cap-input"
              inputClass="font-mono tabular-nums"
              onChange={(v) => draftIndexCap.set(v)}
            />
          </View>
          <Text class="text-sm text-ink-tertiary tabular-nums">
            {`${MIN_TOKEN_CAP} – ${MAX_TOKEN_CAP} tok`}
          </Text>
        </View>

        {/* Section 3: Hot-Layer Optimizer */}
        <View
          style={G2}
          testID="memory-config-optimizer"
          class="rounded-[12px] bg-surface border border-border p-3.5 gap-2.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">
              {t("memory.config.optimizerTitle")}
            </Text>
            <ToneBadge
              label={`${props.budget.hotUsed} / ${props.budget.hotCap} tok`}
              tone={budgetTone()}
            />
          </View>

          <Text class="text-sm text-ink-tertiary tabular-nums">
            {t("memory.budget.hardCapHint", { hardCap: String(props.budget.hotHardCap) })}
          </Text>
          <Text class="text-sm text-ink-secondary">{t("memory.config.optimizerHint")}</Text>

          <If
            when={props.budget.topHotEntries.length > 0}
            else={
              <View style={G2} class="rounded-[10px] bg-tint-field px-3 py-2.5">
                <Text class="text-sm text-ink-secondary">
                  {t("memory.config.optimizerEmpty")}
                </Text>
              </View>
            }
          >
            <View class="gap-2">
              <Each of={props.budget.topHotEntries} key={(item) => item.entry.id}>
                {(item) => (
                  <View
                    style={G2}
                    class="rounded-[10px] bg-tint-field border border-border px-3 py-2 flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-1 min-w-0 gap-1">
                      <Text class="text-base text-foreground truncate">
                        {truncatePreview(item().entry)}
                      </Text>
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                          {t("memory.budget.entryTokens", { tokens: String(item().tokens) })}
                        </Text>
                        <If when={Boolean(item().entry.topic_path)}>
                          <Text class="text-xs font-mono text-ink-tertiary truncate">
                            {item().entry.topic_path ?? ""}
                          </Text>
                        </If>
                      </View>
                    </View>
                    <ToneButton
                      label={t("memory.tier.demote")}
                      variant="ghost"
                      size="sm"
                      busy={props.busyDemoteId === item().entry.id}
                      disabled={Boolean(props.busyDemoteId)}
                      testID={`memory-config-demote-${item().entry.id}`}
                      onPress={() => props.onDemoteEntry(item().entry)}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>

        {/* Section 4: Local Harness Memory Isolation (ADR-0006 Decision 4) */}
        <View
          style={G2}
          testID="memory-config-harness-panel"
          class="rounded-[12px] bg-surface border border-border p-3.5 gap-2.5"
        >
          <Text class="text-base font-semibold text-foreground">
            {t("memory.config.harnessTitle")}
          </Text>
          <View class="gap-2">
            <Each of={HARNESS_ISOLATION_SPECS} key={(spec) => spec.id}>
              {(spec) => (
                <View
                  style={G2}
                  class="rounded-[10px] bg-tint-field border border-border px-3 py-2 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-base font-medium text-foreground">{spec().name}</Text>
                    <ToneBadge label={t(spec().statusKey)} tone={spec().tone} />
                  </View>
                  <Text class="text-sm text-ink-secondary">{t(spec().descKey)}</Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
    </ToneSheet>
  );
}
