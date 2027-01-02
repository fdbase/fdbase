/**
 * MemoryEditorDialog & MemoryConflictDialog — Create/Edit memory modal with real-time
 * ADR-0006 hot-layer token budget preview, topic path suggestions, summary/tags fields,
 * and optimistic CAS 409 conflict resolution dialog.
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type { MemoryConflictBody, MemoryEntry, MemoryTier } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  estimateEntryTokens,
  estimateTextTokens,
  formatTagsInput,
  parseTagsInput,
} from "./memoryModel";

export interface ConflictResolutionState {
  entryId: string;
  conflict: MemoryConflictBody;
  myContent: string;
  mySummaryLine: string;
  myCategory: MemoryEntry["category"];
  myTier: MemoryTier;
  myTopicPath: string;
  myTags: string[];
}

export interface MemoryEditorPayload {
  content: string;
  summary_line: string;
  category: MemoryEntry["category"];
  tier: MemoryTier;
  topic_path: string;
  tags: string[];
  source: string;
}

export interface MemoryEditorDialogProps {
  open: boolean;
  editingEntry: MemoryEntry | null;
  defaultTier: MemoryTier;
  existingTopicPaths: readonly string[];
  currentHotTokens: number;
  hotTokenCap: number;
  saving: boolean;
  formError: string | null;
  onClearError: () => void;
  onClose: () => void;
  onSubmit: (payload: MemoryEditorPayload) => void;
}

export interface MemoryConflictDialogProps {
  conflictState: ConflictResolutionState | null;
  resolving: boolean;
  onClose: () => void;
  onUseServer: () => void;
  onOverwrite: () => void;
}

const CATEGORY_SPECS: ReadonlyArray<{ value: MemoryEntry["category"]; labelKey: MessageKey }> = [
  { value: "fact", labelKey: "memory.cat.fact" },
  { value: "preference", labelKey: "memory.cat.preference" },
  { value: "decision", labelKey: "memory.cat.decision" },
  { value: "procedure", labelKey: "memory.cat.procedure" },
  { value: "episode", labelKey: "memory.cat.episode" },
];

const CATEGORY_LABEL_KEYS: Record<MemoryEntry["category"], MessageKey> = {
  fact: "memory.cat.fact",
  preference: "memory.cat.preference",
  decision: "memory.cat.decision",
  procedure: "memory.cat.procedure",
  episode: "memory.cat.episode",
};

const categorySelectItems = (): SelectItem[] =>
  CATEGORY_SPECS.map((opt) => ({
    value: opt.value,
    title: t(opt.labelKey),
  }));

const draftTierSegments = (): readonly ToneSegmentedItem<MemoryTier>[] => [
  { value: "hot_index", label: t("memory.tier.hot_index"), testID: "memory-draft-tier-hot_index" },
  { value: "cold_note", label: t("memory.tier.cold_note"), testID: "memory-draft-tier-cold_note" },
];

function categoryLabel(category: MemoryEntry["category"] | undefined): string {
  const key = category ? CATEGORY_LABEL_KEYS[category] : undefined;
  return key ? t(key) : t("memory.cat.fact");
}

function tierLabel(tier: MemoryTier | undefined): string {
  return tier === "hot_index" ? t("memory.tier.hot_index") : t("memory.tier.cold_note");
}

export function MemoryEditorDialog(props: MemoryEditorDialogProps): JSX.Element {
  // Independent per-field controlled signals to avoid ToneInput jitter
  const draftCategory = signal<MemoryEntry["category"]>("fact");
  const draftTier = signal<MemoryTier>("cold_note");
  const draftTopicPath = signal<string>("");
  const draftSummaryLine = signal<string>("");
  const draftTags = signal<string>("");
  const draftContent = signal<string>("");
  const draftSource = signal<string>("");

  let wasOpen = false;
  let lastSyncedKey = "";

  effect(() => {
    const isOpen = props.open;
    const entry = props.editingEntry;
    const defaultTier = props.defaultTier;
    const syncKey = entry ? `edit:${entry.id}:${entry.version_rev ?? 0}` : `new:${defaultTier}`;

    if (isOpen && (!wasOpen || lastSyncedKey !== syncKey)) {
      wasOpen = true;
      lastSyncedKey = syncKey;
      void Promise.resolve().then(() => {
        if (entry) {
          draftCategory.set(entry.category);
          draftTier.set(entry.tier ?? "cold_note");
          draftTopicPath.set(entry.topic_path ?? "");
          draftSummaryLine.set(entry.summary_line ?? "");
          draftTags.set(formatTagsInput(entry.tags));
          draftContent.set(entry.content);
          draftSource.set(entry.source_uri ?? entry.source ?? "");
        } else {
          draftCategory.set("fact");
          draftTier.set(defaultTier);
          draftTopicPath.set("");
          draftSummaryLine.set("");
          draftTags.set("");
          draftContent.set("");
          draftSource.set("");
        }
      });
    } else if (!isOpen && wasOpen) {
      wasOpen = false;
      lastSyncedKey = "";
    }
  });

  const topicSuggestions = computed<string[]>(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of props.existingTopicPaths) {
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      list.push(trimmed);
      if (list.length >= 6) break;
    }
    return list;
  });

  const entryTokens = computed<number>(() => estimateTextTokens(draftContent()));

  const previousHotContribution = computed<number>(() => {
    const entry = props.editingEntry;
    if (!entry) return 0;
    return (entry.tier ?? "cold_note") === "hot_index" ? estimateEntryTokens(entry) : 0;
  });

  const projectedHotTokens = computed<number>(() => {
    const base = Math.max(0, props.currentHotTokens - previousHotContribution());
    return draftTier() === "hot_index" ? base + entryTokens() : base;
  });

  const exceedsSoftCap = computed<boolean>(
    () =>
      draftTier() === "hot_index" &&
      props.hotTokenCap > 0 &&
      projectedHotTokens() > props.hotTokenCap,
  );

  const hotPreviewTone = computed<"neutral" | "accent" | "warning">(() => {
    if (exceedsSoftCap()) return "warning";
    if (props.hotTokenCap > 0 && projectedHotTokens() >= Math.floor(props.hotTokenCap * 0.9)) {
      return "warning";
    }
    return "accent";
  });

  const handleSubmit = () => {
    props.onSubmit({
      content: draftContent().trim(),
      summary_line: draftSummaryLine().trim(),
      category: draftCategory(),
      tier: draftTier(),
      topic_path: draftTopicPath().trim(),
      tags: parseTagsInput(draftTags()),
      source: draftSource().trim(),
    });
  };

  return (
    <ToneDialog
      open={props.open}
      title={props.editingEntry ? t("memory.edit") : t("memory.add")}
      widthClass="w-[540px]"
      testID="memory-editor-dialog"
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
            testID="memory-save-btn"
            onPress={handleSubmit}
          />
        </View>
      }
    >
      {/* Category & Tier Row */}
      <View class="flex-row items-end gap-3">
        <View class="gap-1 flex-1">
          <Text class="text-base font-medium text-ink-secondary">{t("memory.typeLabel")}</Text>
          <StyledSelect
            items={categorySelectItems()}
            value={draftCategory()}
            accessibilityLabel={t("memory.typeA11y")}
            onChange={(value) => {
              if (value) draftCategory.set(value as MemoryEntry["category"]);
            }}
          />
        </View>
        <View class="gap-1">
          <Text class="text-base font-medium text-ink-secondary">{t("memory.tierLabel")}</Text>
          <ToneSegmented
            items={draftTierSegments()}
            value={draftTier}
            accessibilityLabel={t("memory.tierA11y")}
            onChange={(value) => draftTier.set(value)}
          />
        </View>
      </View>

      {/* Topic Path + Quick Suggestions */}
      <View class="gap-1.5">
        <ToneInput
          label={t("memory.topicPathLabel")}
          value={draftTopicPath()}
          placeholder={t("memory.topicPathPlaceholder")}
          testID="memory-topic-input"
          onChange={(v) => draftTopicPath.set(v)}
        />
        <If when={topicSuggestions().length > 0}>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <Each of={topicSuggestions()} key={(path) => path}>
              {(path) => {
                const isActive = () => draftTopicPath().trim() === path();
                return (
                  <Button
                    style={{ ...G2, ...MOTION.press }}
                    accessibilityLabel={path()}
                    class={`min-h-7 px-2.5 py-1 rounded-full border focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.97] ${
                      isActive()
                        ? "bg-cobalt/12 border-cobalt/30"
                        : "bg-tint-field border-border hover:bg-tint-strong"
                    }`}
                    onPress={() => draftTopicPath.set(path())}
                  >
                    <Text
                      class={`text-sm font-mono ${
                        isActive() ? "text-cobalt font-medium" : "text-ink-secondary"
                      }`}
                    >
                      {path()}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* One-line Summary */}
      <ToneInput
        label={t("memory.summaryLabel")}
        value={draftSummaryLine()}
        placeholder={t("memory.summaryPlaceholder")}
        testID="memory-summary-input"
        onChange={(v) => draftSummaryLine.set(v)}
      />

      {/* Tags */}
      <ToneInput
        label={t("memory.tagsLabel")}
        value={draftTags()}
        placeholder={t("memory.tagsPlaceholder")}
        testID="memory-tags-input"
        onChange={(v) => draftTags.set(v)}
      />

      {/* Content */}
      <ToneInput
        label={t("memory.contentLabel")}
        value={draftContent()}
        placeholder={t("memory.contentPlaceholder")}
        multiline={true}
        error={props.formError}
        autoFocus={true}
        testID="memory-content-input"
        inputClass="min-h-[96px]"
        onChange={(v) => {
          draftContent.set(v);
          if (props.formError) props.onClearError();
        }}
      />

      {/* Real-time Token & Hot-Layer Budget Impact Bar */}
      <View
        style={G2}
        testID="memory-editor-token-preview"
        class={`rounded-[10px] px-3 py-2 gap-1.5 border ${
          exceedsSoftCap()
            ? "bg-warning/10 border-warning/30"
            : "bg-tint-field border-border"
        }`}
      >
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <Text class="text-sm text-ink-secondary tabular-nums">
            {t("memory.budget.entryTokens", { tokens: String(entryTokens()) })}
          </Text>
          <If when={draftTier() === "hot_index"}>
            <ToneBadge
              label={t("memory.budget.preview", {
                used: String(projectedHotTokens()),
                cap: String(props.hotTokenCap),
              })}
              tone={hotPreviewTone()}
            />
          </If>
        </View>
        <If when={exceedsSoftCap()}>
          <Text class="text-sm text-attention">{t("memory.budget.softWarn")}</Text>
        </If>
      </View>

      {/* Source (Create mode only) */}
      <If when={!props.editingEntry}>
        <ToneInput
          label={t("memory.sourceOptional")}
          value={draftSource()}
          placeholder="fdb://…"
          testID="memory-source-input"
          onChange={(v) => draftSource.set(v)}
        />
      </If>
    </ToneDialog>
  );
}

export function MemoryConflictDialog(props: MemoryConflictDialogProps): JSX.Element {
  return (
    <ToneDialog
      open={Boolean(props.conflictState)}
      role="alertdialog"
      widthClass="w-[540px]"
      title={t("memory.conflict.title")}
      description={
        props.conflictState
          ? t("memory.conflict.desc", {
              expected: String(props.conflictState.conflict.expected_rev),
              current: String(props.conflictState.conflict.current_rev),
            })
          : undefined
      }
      testID="memory-conflict-dialog"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2">
          <ToneButton
            label={t("memory.conflict.useServer")}
            variant="ghost"
            disabled={props.resolving}
            testID="memory-conflict-use-server"
            onPress={props.onUseServer}
          />
          <ToneButton
            label={t("memory.conflict.overwrite")}
            variant="primary"
            busy={props.resolving}
            testID="memory-conflict-overwrite"
            onPress={props.onOverwrite}
          />
        </View>
      }
    >
      <If when={Boolean(props.conflictState)}>
        <View class="gap-2.5">
          {/* Server Latest */}
          <View style={G2} class="rounded-[12px] bg-tint-field border border-border px-3.5 py-2.5 gap-1.5">
            <View class="flex-row items-center justify-between gap-2 flex-wrap">
              <Text class="text-sm font-medium text-ink-secondary tabular-nums">
                {t("memory.conflict.serverLabel", {
                  rev: String(props.conflictState!.conflict.current_rev),
                })}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <ToneBadge
                  label={tierLabel(props.conflictState!.conflict.latest.tier)}
                  tone={
                    props.conflictState!.conflict.latest.tier === "hot_index"
                      ? "accent"
                      : "neutral"
                  }
                />
                <ToneBadge
                  label={categoryLabel(props.conflictState!.conflict.latest.category)}
                  tone="neutral"
                />
              </View>
            </View>
            <If when={Boolean(props.conflictState!.conflict.latest.summary_line)}>
              <Text class="text-sm font-medium text-ink-secondary">
                {props.conflictState!.conflict.latest.summary_line ?? ""}
              </Text>
            </If>
            <Text class="text-base text-foreground">
              {props.conflictState!.conflict.latest.content}
            </Text>
          </View>

          {/* My Local Changes */}
          <View style={G2} class="rounded-[12px] bg-surface border border-outline px-3.5 py-2.5 gap-1.5">
            <View class="flex-row items-center justify-between gap-2 flex-wrap">
              <Text class="text-sm font-medium text-ink-secondary">
                {t("memory.conflict.mineLabel")}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <ToneBadge
                  label={tierLabel(props.conflictState!.myTier)}
                  tone={props.conflictState!.myTier === "hot_index" ? "accent" : "neutral"}
                />
                <ToneBadge label={categoryLabel(props.conflictState!.myCategory)} tone="neutral" />
              </View>
            </View>
            <If when={Boolean(props.conflictState!.mySummaryLine)}>
              <Text class="text-sm font-medium text-ink-secondary">
                {props.conflictState!.mySummaryLine}
              </Text>
            </If>
            <Text class="text-base text-foreground">{props.conflictState!.myContent}</Text>
          </View>
        </View>
      </If>
    </ToneDialog>
  );
}
