/**
 * MemoryDetailInspector — Right-hand detail inspector for a selected MemoryHub entry (ADR-0006).
 * Displays status/content, quick actions, token & driver metadata, and provenance/recall telemetry.
 */
import { computed, type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type { MemoryAuthorKind, MemoryEntry, MemoryRecallHit } from "../../lib/types";
import { openMemoryEntryInSidePane } from "../../shell/sidepane";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import { formatShortDateTime } from "../workspace/workspaceData";
import { estimateEntryTokens, renderEntryMarkdown, visibleTags } from "./memoryModel";

export interface MemoryDetailInspectorProps {
  entry: MemoryEntry | null;
  hotCap: number;
  recallHit?: MemoryRecallHit;
  busyTier?: boolean;
  onClose: () => void;
  onToggleTier: (entry: MemoryEntry) => void;
  onTogglePin: (entry: MemoryEntry) => void;
  onEdit: (entry: MemoryEntry) => void;
  onOpenHistory: (entry: MemoryEntry) => void;
  onDelete: (entry: MemoryEntry) => void;
  onCopyText: (text: string) => void;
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

function categoryLabel(category: MemoryEntry["category"] | undefined): string {
  const key = category ? CATEGORY_LABEL_KEYS[category] : undefined;
  return key ? t(key) : t("memory.cat.fact");
}

function authorLabel(kind: MemoryAuthorKind | undefined): string {
  const key = kind ? AUTHOR_LABEL_KEYS[kind] : undefined;
  return key ? t(key) : t("memory.author.user");
}

function resolveFdbSourceUri(entry: MemoryEntry): string | null {
  const uri = entry.source_uri?.trim();
  if (uri && uri.startsWith("fdb://")) return uri;
  const src = entry.source?.trim();
  if (src && src.startsWith("fdb://")) return src;
  return null;
}

function resolveSourceDisplay(entry: MemoryEntry): string {
  return (
    entry.source_label?.trim() ||
    entry.source?.trim() ||
    entry.source_uri?.trim() ||
    t("common.manualEntry")
  );
}

function formatRecallPercent(score: number): string {
  if (!Number.isFinite(score)) return "0";
  const pct = score <= 1 ? Math.round(score * 100) : Math.round(score);
  return String(Math.max(0, Math.min(100, pct)));
}

export function MemoryDetailInspector(props: MemoryDetailInspectorProps): JSX.Element {
  const isHot = computed<boolean>(() => (props.entry?.tier ?? "cold_note") === "hot_index");

  const entryTokens = computed<number>(() => {
    const e = props.entry;
    return e ? estimateEntryTokens(e) : 0;
  });

  const hotCapPercent = computed<number>(() => {
    if (props.hotCap <= 0) return 0;
    return Math.round((entryTokens() / props.hotCap) * 100);
  });

  const tags = computed<string[]>(() => {
    const e = props.entry;
    return e ? visibleTags(e.tags) : [];
  });

  const redactionCount = computed<number>(() => props.entry?.redaction_count ?? 0);

  const fdbSourceUri = computed<string | null>(() => {
    const e = props.entry;
    return e ? resolveFdbSourceUri(e) : null;
  });

  const sourceDisplay = computed<string>(() => {
    const e = props.entry;
    return e ? resolveSourceDisplay(e) : "";
  });

  const showSummary = computed<boolean>(() => {
    const e = props.entry;
    if (!e?.summary_line) return false;
    const summary = e.summary_line.trim();
    return summary.length > 0 && summary !== e.content.trim();
  });

  return (
    <View
      class="w-[336px] shrink-0 border-l border-border bg-surface flex-col overflow-hidden"
      testID="memory-detail-inspector"
    >
      {/* Inspector Header */}
      <View class="h-[48px] px-4 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="file-text" size={15} />
          <Text class="text-lg font-semibold text-foreground">{t("memory.inspector.title")}</Text>
        </View>
        <View class="flex-row items-center gap-1">
          <If when={Boolean(props.entry)}>
            <ToneButton
              variant="ghost"
              size="icon"
              testID="memory-inspector-open-sidepane"
              accessibilityLabel={t("sidepane.openInSidePane")}
              tooltip={t("sidepane.openInSidePane")}
              onPress={() => {
                if (props.entry) openMemoryEntryInSidePane(props.entry);
              }}
            >
              <ToneIcon name="panel-right" size={14} />
            </ToneButton>
          </If>
          <ToneButton
            variant="ghost"
            size="icon"
            testID="memory-inspector-close"
            accessibilityLabel={t("common.close")}
            tooltip={t("common.close")}
            onPress={props.onClose}
          >
            <ToneIcon name="x" size={14} />
          </ToneButton>
        </View>
      </View>

      {/* Empty State */}
      <If when={!props.entry}>
        <View class="flex-1 items-center justify-center px-6 py-10 gap-2">
          <ToneIcon name="sparkles" size={18} class="tint-ink-tertiary" />
          <Text class="text-sm text-ink-tertiary text-center leading-relaxed">
            {t("memory.inspector.empty")}
          </Text>
        </View>
      </If>

      {/* Selected Entry Detail */}
      <If when={Boolean(props.entry)}>
        <Scroll class="flex-1" contentClass="px-4 py-4 gap-5">
          {/* 1. Status & Content Section */}
          <View class="gap-2.5">
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <ToneBadge
                label={isHot() ? t("memory.tier.hot_index") : t("memory.tier.cold_note")}
                tone={isHot() ? "accent" : "neutral"}
              />
              <ToneBadge label={categoryLabel(props.entry?.category)} tone="neutral" />
              <ToneBadge label={`v${props.entry?.version_rev ?? 1}`} tone="neutral" />
              <If when={Boolean(props.entry?.pinned)}>
                <View
                  style={G2}
                  class="flex-row items-center gap-1 rounded-full bg-cobalt/12 px-2 py-0.5"
                >
                  <ToneIcon name="star-filled" size={11} class="tint-cobalt" />
                  <Text class="text-xs font-medium text-cobalt">{t("memory.rail.pinned")}</Text>
                </View>
              </If>
              <If when={redactionCount() > 0}>
                <View
                  style={G2}
                  class="flex-row items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5"
                >
                  <ToneIcon name="lock" size={11} class="tint-attention" />
                  <Text class="text-xs font-medium text-attention tabular-nums">
                    {t("memory.redactedBadge", { count: String(redactionCount()) })}
                  </Text>
                </View>
              </If>
            </View>

            <If when={showSummary()}>
              <Text class="text-base font-medium text-foreground leading-snug">
                {props.entry?.summary_line?.trim() ?? ""}
              </Text>
            </If>

            <Text class="text-base text-foreground leading-relaxed">
              {props.entry?.content ?? ""}
            </Text>

            <If when={tags().length > 0}>
              <View class="flex-row items-center gap-1.5 flex-wrap pt-0.5">
                <Each of={tags()} key={(tag) => tag}>
                  {(tag) => <ToneBadge label={`#${tag()}`} tone="neutral" />}
                </Each>
              </View>
            </If>
          </View>

          {/* 2. Quick Actions Section */}
          <View class="border-t border-border pt-4 gap-2">
            <ToneButton
              label={isHot() ? t("memory.tier.demote") : t("memory.tier.promote")}
              variant="secondary"
              size="sm"
              busy={props.busyTier}
              testID="memory-inspector-tier-btn"
              class="w-full"
              onPress={() => {
                const e = props.entry;
                if (e) props.onToggleTier(e);
              }}
            >
              <ToneIcon name={isHot() ? "arrow-down" : "arrow-up"} size={13} />
            </ToneButton>

            <View class="flex-row items-center gap-1.5">
              <ToneButton
                label={t("memory.copy.content")}
                variant="ghost"
                size="sm"
                testID="memory-inspector-copy-content"
                class="flex-1"
                onPress={() => {
                  const e = props.entry;
                  if (e) props.onCopyText(e.content);
                }}
              >
                <ToneIcon name="copy" size={13} />
              </ToneButton>
              <ToneButton
                label={t("memory.copy.markdown")}
                variant="ghost"
                size="sm"
                testID="memory-inspector-copy-md"
                class="flex-1"
                onPress={() => {
                  const e = props.entry;
                  if (e) props.onCopyText(renderEntryMarkdown(e));
                }}
              >
                <ToneIcon name="file-text" size={13} />
              </ToneButton>
            </View>

            <View class="flex-row items-center gap-1.5 flex-wrap">
              <ToneButton
                label={props.entry?.pinned ? t("memory.unpin") : t("memory.pin")}
                variant="ghost"
                size="sm"
                selected={Boolean(props.entry?.pinned)}
                onPress={() => {
                  const e = props.entry;
                  if (e) props.onTogglePin(e);
                }}
              >
                <ToneIcon name={props.entry?.pinned ? "star-filled" : "star"} size={13} />
              </ToneButton>
              <ToneButton
                label={t("common.edit")}
                variant="ghost"
                size="sm"
                onPress={() => {
                  const e = props.entry;
                  if (e) props.onEdit(e);
                }}
              >
                <ToneIcon name="pencil" size={13} />
              </ToneButton>
              <ToneButton
                label={t("memory.history")}
                variant="ghost"
                size="sm"
                onPress={() => {
                  const e = props.entry;
                  if (e) props.onOpenHistory(e);
                }}
              >
                <ToneIcon name="sparkles" size={13} />
              </ToneButton>
              <ToneButton
                label={t("common.delete")}
                variant="ghost"
                size="sm"
                onPress={() => {
                  const e = props.entry;
                  if (e) props.onDelete(e);
                }}
              >
                <ToneIcon name="trash-2" size={13} class="tint-destructive" />
              </ToneButton>
            </View>
          </View>

          {/* 3. Metadata Section */}
          <View class="border-t border-border pt-4 gap-2">
            <Text class="text-sm font-medium text-ink-tertiary">
              {t("memory.inspector.metadata")}
            </Text>

            <View class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.tokens")}</Text>
                <Text class="text-sm text-foreground font-mono tabular-nums">
                  {`~${entryTokens()} tok (${hotCapPercent()}%)`}
                </Text>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.rail.topics")}</Text>
                <Text class="text-sm text-foreground font-mono truncate max-w-[188px]">
                  {props.entry?.topic_path?.trim() || t("memory.rail.uncategorized")}
                </Text>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.author")}</Text>
                <Text class="text-base text-foreground">
                  {authorLabel(props.entry?.author_kind)}
                </Text>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.redactions")}</Text>
                <Text class="text-base text-foreground tabular-nums">{String(redactionCount())}</Text>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.provider")}</Text>
                <Text class="text-sm text-foreground font-mono truncate max-w-[188px]">
                  {props.entry?.provider_id ?? "builtin.space"}
                </Text>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.strategy")}</Text>
                <Text class="text-sm text-foreground font-mono truncate max-w-[188px]">
                  {props.entry?.strategy_skill_slug ?? "memory-default"}
                </Text>
              </View>
            </View>
          </View>

          {/* 4. Provenance, Timestamps & Recall Section */}
          <View class="border-t border-border pt-4 gap-2">
            <Text class="text-sm font-medium text-ink-tertiary">
              {t("memory.inspector.provenance")}
            </Text>

            <View class="gap-1.5">
              <If
                when={Boolean(fdbSourceUri())}
                else={
                  <View class="flex-row items-center gap-1.5 py-0.5">
                    <ToneIcon name="link" size={12} class="tint-ink-tertiary" />
                    <Text class="text-sm text-ink-secondary font-mono truncate flex-1">
                      {sourceDisplay()}
                    </Text>
                  </View>
                }
              >
                <Button
                  accessibilityLabel={t("memory.openSourceA11y", { source: sourceDisplay() })}
                  tooltip={<ToneTooltip label={fdbSourceUri() ?? ""} placement="top" />}
                  style={{ ...G2, ...MOTION.press }}
                  class="flex-row items-center gap-1.5 px-2 py-1.5 -mx-2 rounded-[8px] hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => {
                    const uri = fdbSourceUri();
                    if (uri) props.onOpenSourceUri(uri);
                  }}
                >
                  <ToneIcon name="link" size={12} class="tint-cobalt" />
                  <Text class="text-sm text-cobalt font-mono truncate flex-1">
                    {sourceDisplay()}
                  </Text>
                </Button>
              </If>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.createdAt")}</Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {formatShortDateTime(props.entry?.created_at) || "—"}
                </Text>
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-secondary">{t("memory.inspector.updatedAt")}</Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {formatShortDateTime(props.entry?.updated_at) || "—"}
                </Text>
              </View>

              <If when={Boolean(props.recallHit)}>
                <View
                  style={G2}
                  class="mt-1.5 rounded-[10px] bg-tint-field px-2.5 py-2 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1">
                      <ToneIcon name="sparkles" size={12} class="tint-cobalt" />
                      <Text class="text-sm font-medium text-cobalt tabular-nums">
                        {t("memory.recall.score", {
                          pct: props.recallHit ? formatRecallPercent(props.recallHit.score) : "0",
                        })}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-secondary font-mono truncate max-w-[150px]">
                      {t("memory.recall.via", {
                        via: props.recallHit?.matched_via ?? "",
                      })}
                    </Text>
                  </View>
                </View>
              </If>
            </View>
          </View>
        </Scroll>
      </If>
    </View>
  );
}
