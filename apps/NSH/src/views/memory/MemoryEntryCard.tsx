/**
 * MemoryEntryCard — High-density, Tone UI compliant card for a MemoryHub entry.
 * Preserves all legacy `memory-*` testIDs while adding inspector selection,
 * bulk-selection checkbox, token estimate, redaction warning, non-user author badge,
 * recall relevance score, summary line, tag pills, and one-click hot/cold tier toggle.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type {
  MemoryAuthorKind,
  MemoryEntry,
  MemoryRecallHit,
  MemoryTier,
} from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { formatShortDateTime } from "../workspace/workspaceData";
import { estimateEntryTokens, visibleTags } from "./memoryModel";

export interface MemoryEntryCardProps {
  entry: MemoryEntry;
  selected: boolean;
  bulkMode: boolean;
  checked: boolean;
  recallHit?: MemoryRecallHit;
  busyTier?: boolean;
  onSelect: (entry: MemoryEntry) => void;
  onToggleCheck: (entryId: string) => void;
  onToggleTier: (entry: MemoryEntry) => void;
  onTogglePin: (entry: MemoryEntry) => void;
  onOpenHistory: (entry: MemoryEntry) => void;
  onEdit: (entry: MemoryEntry) => void;
  onDelete: (entry: MemoryEntry) => void;
  onOpenSourceUri: (uri: string) => void;
}

const CATEGORY_LABEL_KEYS: Record<MemoryEntry["category"], MessageKey> = {
  fact: "memory.cat.fact",
  preference: "memory.cat.preference",
  decision: "memory.cat.decision",
  procedure: "memory.cat.procedure",
  episode: "memory.cat.episode",
};

const AUTHOR_LABEL_KEYS: Record<MemoryAuthorKind, MessageKey> = {
  user: "memory.author.user",
  agent_hitl: "memory.author.agent_hitl",
  dream: "memory.author.dream",
  import: "memory.author.import",
  system: "memory.author.system",
};

function memoryCategoryLabel(category: MemoryEntry["category"] | undefined): string {
  const key = category ? CATEGORY_LABEL_KEYS[category] : undefined;
  return key ? t(key) : (category ?? t("memory.cat.fact"));
}

function memoryTierLabel(tier: MemoryTier | undefined): string {
  return tier === "hot_index" ? t("memory.tier.hot_index") : t("memory.tier.cold_note");
}

function authorKindLabel(kind: MemoryAuthorKind | undefined): string {
  const key = kind ? AUTHOR_LABEL_KEYS[kind] : undefined;
  return key ? t(key) : t("memory.author.user");
}

export function MemoryEntryCard(props: MemoryEntryCardProps): JSX.Element {
  const isHot = () => (props.entry.tier ?? "cold_note") === "hot_index";
  const fdbSourceUri = (): string | null => {
    if (props.entry.source_uri?.startsWith("fdb://")) return props.entry.source_uri;
    if (props.entry.source?.startsWith("fdb://")) return props.entry.source;
    return null;
  };
  const sourceDisplayLabel = (): string =>
    props.entry.source_label || props.entry.source || props.entry.source_uri || "";
  const summaryText = (): string => props.entry.summary_line?.trim() ?? "";
  const showSummary = (): boolean =>
    summaryText().length > 0 && summaryText() !== props.entry.content.trim();
  const entryTags = (): string[] => visibleTags(props.entry.tags);
  const redactionCount = (): number => props.entry.redaction_count ?? 0;
  const recallPct = (): number => {
    const score = props.recallHit?.score ?? 0;
    return Math.round(Math.min(1, Math.max(0, score)) * 100);
  };

  return (
    <View
      style={G2}
      class={`rounded-[14px] px-4 py-3.5 flex-row items-start gap-3 ${
        props.selected
          ? "border border-cobalt/40 bg-tint-field/60"
          : "border border-border bg-surface"
      }`}
      testID={`memory-entry-${props.entry.id}`}
    >
      {/* Bulk-selection checkbox */}
      <If when={props.bulkMode}>
        <Button
          testID={`memory-check-${props.entry.id}`}
          accessibilityLabel={t("common.select")}
          selected={props.checked}
          style={MOTION.press}
          class={`mt-0.5 h-5 w-5 rounded-[6px] border items-center justify-center shrink-0 active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
            props.checked
              ? "bg-primary border-primary"
              : "bg-surface border-outline hover:bg-tint-field"
          }`}
          onPress={() => props.onToggleCheck(props.entry.id)}
        >
          <If when={props.checked}>
            <ToneIcon name="check" size={12} class="tint-primary-foreground" />
          </If>
        </Button>
      </If>

      {/* Main Card Column */}
      <View class="flex-1 min-w-0 gap-2">
        {/* Row 1: Unified Metadata Header (Left: tier/category/topic/rev/tok/badges, Right: date) */}
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 flex-wrap flex-1 min-w-0">
            <ToneBadge
              label={memoryTierLabel(props.entry.tier)}
              tone={isHot() ? "accent" : "neutral"}
            />
            <ToneBadge label={memoryCategoryLabel(props.entry.category)} tone="neutral" />

            <If when={Boolean(props.entry.topic_path)}>
              <Text
                testID={`memory-topic-${props.entry.id}`}
                class="text-xs font-mono text-ink-secondary truncate max-w-[180px]"
              >
                {props.entry.topic_path ?? ""}
              </Text>
            </If>

            <Text
              testID={`memory-rev-${props.entry.id}`}
              class="text-xs font-mono text-ink-tertiary tabular-nums"
            >
              {`v${props.entry.version_rev ?? 1}`}
            </Text>

            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {`~${estimateEntryTokens(props.entry)} tok`}
            </Text>

            <If when={Boolean(props.entry.pinned)}>
              <View class="h-1.5 w-1.5 rounded-full bg-cobalt" />
            </If>

            <If when={Boolean(props.entry.stale)}>
              <View testID={`memory-stale-badge-${props.entry.id}`}>
                <ToneBadge label={t("memory.stale.badge")} tone="warning" />
              </View>
            </If>

            <If when={redactionCount() > 0}>
              <View testID={`memory-redacted-${props.entry.id}`}>
                <ToneBadge
                  label={t("memory.redactedBadge", { count: String(redactionCount()) })}
                  tone="warning"
                />
              </View>
            </If>

            <If when={Boolean(props.entry.author_kind && props.entry.author_kind !== "user")}>
              <ToneBadge label={authorKindLabel(props.entry.author_kind)} tone="neutral" />
            </If>

            <If when={Boolean(props.recallHit)}>
              <View
                testID={`memory-recall-score-${props.entry.id}`}
                class="flex-row items-center gap-1"
              >
                <ToneBadge
                  label={t("memory.recall.score", { pct: String(recallPct()) })}
                  tone="success"
                />
                <If when={Boolean(props.recallHit?.matched_via)}>
                  <Text class="text-xs font-mono text-ink-tertiary">
                    {t("memory.recall.via", { via: props.recallHit?.matched_via ?? "" })}
                  </Text>
                </If>
              </View>
            </If>
          </View>

          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {formatShortDateTime(props.entry.updated_at)}
          </Text>
        </View>

        {/* Row 2: Clickable Body Area -> Opens Inspector */}
        <Button
          accessibilityLabel={t("memory.inspector.title")}
          style={MOTION.press}
          class="w-full items-start text-left rounded-[8px] px-1 py-0.5 -mx-1 hover:bg-tint-field/50 active:scale-[0.995] focus-visible:outline-2 focus-visible:outline-ring gap-1"
          onPress={() => props.onSelect(props.entry)}
        >
          <If when={showSummary()}>
            <Text class="text-base font-medium text-ink-secondary">{summaryText()}</Text>
          </If>

          <Text class="text-base text-foreground leading-relaxed">{props.entry.content}</Text>
        </Button>

        {/* Row 3: Bottom Single-Line Footer (Left: source + tags, Right: actions) */}
        <View class="flex-row items-center justify-between gap-2 pt-1.5 border-t border-border/60">
          <View class="flex-row items-center gap-1.5 flex-wrap flex-1 min-w-0">
            <If when={Boolean(fdbSourceUri())}>
              <Button
                testID={`memory-source-${props.entry.id}`}
                accessibilityLabel={t("memory.openSourceA11y", {
                  source: sourceDisplayLabel(),
                })}
                style={MOTION.press}
                class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[6px] hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                onPress={() => {
                  const uri = fdbSourceUri();
                  if (uri) props.onOpenSourceUri(uri);
                }}
              >
                <ToneIcon name="link" size={11} class="tint-cobalt" />
                <Text class="text-sm text-cobalt font-mono truncate max-w-[220px]">
                  {sourceDisplayLabel()}
                </Text>
              </Button>
            </If>

            <If when={Boolean(props.entry.source) && !fdbSourceUri()}>
              <Text class="text-sm text-ink-tertiary font-mono truncate max-w-[220px]">
                {props.entry.source ?? ""}
              </Text>
            </If>

            <If when={entryTags().length > 0}>
              <Each of={entryTags()} key={(tag) => tag}>
                {(tag) => (
                  <View style={G2} class="rounded-full bg-tint-field px-2 py-0.5">
                    <Text class="text-xs font-mono text-ink-secondary">{`#${tag()}`}</Text>
                  </View>
                )}
              </Each>
            </If>
          </View>

          <View class="flex-row items-center gap-0.5 shrink-0">
            <ToneButton
              label={isHot() ? t("memory.tier.demote") : t("memory.tier.promote")}
              variant="ghost"
              size="sm"
              busy={Boolean(props.busyTier)}
              testID={`memory-tier-toggle-${props.entry.id}`}
              onPress={() => props.onToggleTier(props.entry)}
            >
              <ToneIcon name={isHot() ? "arrow-down" : "arrow-up"} size={12} />
            </ToneButton>

            <ToneButton
              label={props.entry.pinned ? t("memory.unpin") : t("memory.pin")}
              variant="ghost"
              size="sm"
              selected={Boolean(props.entry.pinned)}
              testID={`memory-pin-${props.entry.id}`}
              onPress={() => props.onTogglePin(props.entry)}
            />

            <ToneButton
              label={t("memory.history")}
              variant="ghost"
              size="sm"
              testID={`memory-history-${props.entry.id}`}
              onPress={() => props.onOpenHistory(props.entry)}
            />

            <ToneButton
              label={t("common.edit")}
              variant="ghost"
              size="sm"
              testID={`memory-edit-${props.entry.id}`}
              onPress={() => props.onEdit(props.entry)}
            />

            <ToneButton
              label={t("common.delete")}
              variant="ghost"
              size="sm"
              testID={`memory-delete-${props.entry.id}`}
              onPress={() => props.onDelete(props.entry)}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
