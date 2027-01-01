/**
 * MemoryHotDocView — ADR-0006 `MEMORY.md` document-style hot-index reader.
 * Projects `tier === "hot_index"` entries grouped by category into a crisp paper layout
 * with one-click full Markdown copy, selection, editing, and instant demote-to-cold.
 */
import { computed, type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type { MemoryEntry } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import {
  computeHotBudget,
  estimateEntryTokens,
  filterAndSortMemories,
  renderHotMemoryMarkdown,
} from "./memoryModel";

export interface MemoryHotDocViewProps {
  entries: readonly MemoryEntry[];
  hotCap: number;
  strategySlug: string;
  busyTierId?: string | null;
  onCopyMarkdown: (markdown: string) => void;
  onSelectEntry: (entry: MemoryEntry) => void;
  onEditEntry: (entry: MemoryEntry) => void;
  onDemoteEntry: (entry: MemoryEntry) => void;
  onCreateHot: () => void;
}

interface HotDocSection {
  category: MemoryEntry["category"];
  label: string;
  items: MemoryEntry[];
  tokens: number;
}

const HOT_DOC_CATEGORY_ORDER: readonly MemoryEntry["category"][] = [
  "decision",
  "preference",
  "fact",
  "procedure",
  "episode",
];

const CATEGORY_LABEL_KEYS: Record<MemoryEntry["category"], MessageKey> = {
  decision: "memory.cat.decision",
  preference: "memory.cat.preference",
  fact: "memory.cat.fact",
  procedure: "memory.cat.procedure",
  episode: "memory.cat.episode",
};

function categoryHeading(category: MemoryEntry["category"]): string {
  const key = CATEGORY_LABEL_KEYS[category];
  return key ? t(key) : category;
}

export function MemoryHotDocView(props: MemoryHotDocViewProps): JSX.Element {
  const hotEntries = computed<MemoryEntry[]>(() =>
    filterAndSortMemories(props.entries, {
      tier: "hot_index",
      sortBy: "pinned_updated",
    }),
  );

  const budget = computed(() => computeHotBudget(hotEntries(), props.hotCap));

  const sections = computed<HotDocSection[]>(() => {
    const grouped = new Map<MemoryEntry["category"], MemoryEntry[]>();
    for (const entry of hotEntries()) {
      const list = grouped.get(entry.category);
      if (list) {
        list.push(entry);
      } else {
        grouped.set(entry.category, [entry]);
      }
    }

    const orderedCategories: MemoryEntry["category"][] = [
      ...HOT_DOC_CATEGORY_ORDER.filter((cat) => grouped.has(cat)),
      ...Array.from(grouped.keys()).filter((cat) => !HOT_DOC_CATEGORY_ORDER.includes(cat)),
    ];

    return orderedCategories.map((cat) => {
      const items = grouped.get(cat) ?? [];
      const tokens = items.reduce((sum, item) => sum + estimateEntryTokens(item), 0);
      return {
        category: cat,
        label: categoryHeading(cat),
        items,
        tokens,
      };
    });
  });

  const budgetTone = computed<"success" | "warning" | "danger">(() => {
    const status = budget().status;
    if (status === "over_hard" || status === "over_soft") return "danger";
    if (status === "warning") return "warning";
    return "success";
  });

  const budgetStatusLabel = computed<string>(() => {
    const b = budget();
    if (b.status === "over_hard") {
      return t("memory.budget.overHard", { hardCap: String(b.hotHardCap) });
    }
    if (b.status === "over_soft") return t("memory.budget.overSoft");
    if (b.status === "warning") return t("memory.budget.warning");
    return t("memory.budget.healthy");
  });

  const handleCopyAll = () => {
    const md = renderHotMemoryMarkdown(hotEntries(), {
      hotCap: props.hotCap,
      strategySlug: props.strategySlug,
    });
    props.onCopyMarkdown(md);
  };

  return (
    <View class="flex-1 flex-col overflow-hidden" testID="memory-hot-doc-view">
      <If
        when={hotEntries().length > 0}
        else={
          <ToneEmpty
            title={t("memory.hotDoc.empty")}
            actionLabel={t("memory.add")}
            onAction={props.onCreateHot}
          />
        }
      >
        {/* Document Header Bar */}
        <View class="px-6 py-3 border-b border-border bg-surface flex-row items-center justify-between gap-3 shrink-0">
          <View class="gap-0.5 flex-1 min-w-0">
            <View class="flex-row items-center gap-2 flex-wrap">
              <ToneIcon name="file-text" size={15} class="tint-cobalt" />
              <Text class="text-sm font-semibold text-foreground">{t("memory.hotDoc.title")}</Text>
              <ToneBadge label={budgetStatusLabel()} tone={budgetTone()} />
            </View>
            <Text class="text-xs text-ink-secondary tabular-nums">
              {t("memory.hotDoc.subtitle", {
                count: String(hotEntries().length),
                used: String(budget().hotUsed),
                cap: String(props.hotCap),
              })}
            </Text>
          </View>

          <ToneButton
            label={t("memory.hotDoc.copyAll")}
            variant="primary"
            size="sm"
            testID="memory-hot-doc-copy"
            onPress={handleCopyAll}
          >
            <ToneIcon name="copy" size={13} class="tint-primary-foreground" />
          </ToneButton>
        </View>

        {/* Centered Document Paper Surface */}
        <Scroll class="flex-1" contentClass="px-6 py-6 items-center">
          <View
            style={G2}
            class="max-w-[780px] w-full self-center rounded-[16px] bg-surface border border-border px-6 py-5 gap-4"
          >
            {/* Paper Meta Header */}
            <View class="pb-3 border-b border-border flex-row items-center justify-between gap-2 flex-wrap">
              <View class="flex-row items-center gap-2">
                <Text class="text-base font-semibold font-mono text-foreground">MEMORY.md</Text>
                <ToneBadge label={props.strategySlug || "memory-default"} tone="neutral" />
              </View>
              <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                {`${budget().hotUsed} / ${props.hotCap} tok`}
              </Text>
            </View>

            {/* Category Sections */}
            <Each of={sections()} key={(sec) => sec.category}>
              {(sec) => (
                <View class="gap-2">
                  {/* Section Heading */}
                  <View class="flex-row items-center justify-between gap-2 pt-1">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="text-xs font-mono text-ink-tertiary">##</Text>
                      <Text class="text-sm font-semibold text-foreground">{sec().label}</Text>
                      <Text class="text-xs text-ink-tertiary tabular-nums">
                        {`(${sec().items.length})`}
                      </Text>
                    </View>
                    <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                      {`~${sec().tokens} tok`}
                    </Text>
                  </View>

                  {/* Bullet Entries */}
                  <View class="gap-1">
                    <Each of={sec().items} key={(item) => item.id}>
                      {(item) => {
                        const isBusy = () => props.busyTierId === item().id;
                        const hasSummary = () => {
                          const s = item().summary_line?.trim();
                          return Boolean(s && s !== item().content.trim());
                        };
                        return (
                          <View
                            style={G2}
                            class="flex-row items-start justify-between gap-2 rounded-[10px] px-2.5 py-2 hover:bg-tint-field"
                          >
                            {/* Clickable Bullet Body */}
                            <Button
                              style={MOTION.press}
                              accessibilityLabel={item().content}
                              class="flex-1 min-w-0 flex-row items-start gap-2 text-left active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-ring rounded-[6px]"
                              onPress={() => props.onSelectEntry(item())}
                            >
                              <View class="pt-1.5 shrink-0">
                                <If
                                  when={Boolean(item().pinned)}
                                  else={<View class="h-1.5 w-1.5 rounded-full bg-ink-tertiary" />}
                                >
                                  <ToneIcon name="star-filled" size={11} class="tint-cobalt" />
                                </If>
                              </View>

                              <View class="flex-1 min-w-0 gap-1">
                                <If when={hasSummary()}>
                                  <Text class="text-sm font-medium text-foreground leading-snug">
                                    {item().summary_line?.trim() ?? ""}
                                  </Text>
                                </If>
                                <Text class="text-sm text-foreground leading-relaxed">
                                  {item().content}
                                </Text>
                                <View class="flex-row items-center gap-2 flex-wrap">
                                  <If when={Boolean(item().topic_path?.trim())}>
                                    <Text class="text-xs font-mono text-ink-secondary truncate max-w-[240px]">
                                      {item().topic_path?.trim() ?? ""}
                                    </Text>
                                  </If>
                                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                                    {`~${estimateEntryTokens(item())} tok`}
                                  </Text>
                                  <If when={(item().redaction_count ?? 0) > 0}>
                                    <View class="flex-row items-center gap-1">
                                      <ToneIcon name="lock" size={10} class="tint-attention" />
                                      <Text class="text-xs text-attention tabular-nums">
                                        {t("memory.redactedBadge", {
                                          count: String(item().redaction_count ?? 0),
                                        })}
                                      </Text>
                                    </View>
                                  </If>
                                </View>
                              </View>
                            </Button>

                            {/* Trailing Lightweight Actions */}
                            <View class="flex-row items-center gap-1 shrink-0 pt-0.5">
                              <ToneButton
                                variant="ghost"
                                size="icon"
                                accessibilityLabel={t("common.edit")}
                                tooltip={t("common.edit")}
                                onPress={() => props.onEditEntry(item())}
                              >
                                <ToneIcon name="pencil" size={13} />
                              </ToneButton>
                              <ToneButton
                                label={t("memory.tier.demote")}
                                variant="ghost"
                                size="sm"
                                busy={isBusy()}
                                disabled={Boolean(props.busyTierId) && !isBusy()}
                                testID={`memory-hot-doc-demote-${item().id}`}
                                onPress={() => props.onDemoteEntry(item())}
                              >
                                <ToneIcon name="arrow-down" size={12} />
                              </ToneButton>
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </If>
    </View>
  );
}
