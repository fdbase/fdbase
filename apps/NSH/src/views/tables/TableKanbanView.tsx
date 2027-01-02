/**
 * TableKanbanView.tsx — Upgraded Kanban Board:
 * - Selectable group-by field picker (`select` or `text` fields)
 * - Column reassignment pills (`tables-kanban-move-${rec.id}-${opt}`)
 * - In-column `+ Add card` inline creator pre-populating the column's group value
 * - Pagination Load More support
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input, type SelectItem } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableCellValue, TableRecord, TableSchema } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  getRecordTitle,
  groupRecordsByKanban,
  stripMarkdownSummary,
} from "../workspace/workspaceData";
import { type ExtendedFieldMeta, getTagToneSpec } from "./tableContract";

export interface TableKanbanViewProps {
  table: TableSchema;
  records: readonly TableRecord[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  groupByFieldKey: string | null;
  hasMoreRecords: boolean;
  totalRecords: number;
  loadedRecordCount: number;
  loadingMore: boolean;
  onGroupByFieldChange: (fieldKey: string | null) => void;
  onOpenRow: (rec: TableRecord) => void;
  onMoveCard: (rec: TableRecord, groupFieldKey: string, nextValue: string) => void;
  onQuickAddCard: (initialCells: Record<string, TableCellValue>) => Promise<boolean>;
  onLoadMoreRecords: () => void;
}

export function TableKanbanView(props: TableKanbanViewProps): JSX.Element {
  const addingColKey = signal<string | null>(null);
  const newCardTitle = signal<string>("");
  const composing = signal<boolean>(false);
  const creating = signal<boolean>(false);

  const zh = () => resolvedLocale() === "zh-CN";

  const candidateFields = computed(() =>
    props.table.fields.filter((f) => f.type === "select" || f.type === "text"),
  );

  const groupFieldItems = computed<SelectItem[]>(() =>
    candidateFields().map((f) => ({ value: f.key, title: f.name })),
  );

  const grouped = computed(() =>
    groupRecordsByKanban(props.table.fields, [...props.records], props.groupByFieldKey),
  );

  const primaryField = computed(
    () => props.table.fields.find((f) => f.type === "text") ?? props.table.fields[0] ?? null,
  );

  const colorMap = computed(() => {
    const gf = grouped().groupField;
    if (!gf) return undefined;
    return props.fieldMetaByKey[gf.key]?.optionColors ?? gf.option_colors;
  });

  const handleSubmitQuickCard = async (colKey: string) => {
    if (composing() || creating()) return;
    const title = newCardTitle().trim();
    if (!title) {
      addingColKey.set(null);
      return;
    }
    const pf = primaryField();
    const gf = grouped().groupField;
    const cells: Record<string, TableCellValue> = {};
    if (pf) cells[pf.key] = title;
    if (gf && colKey !== "__unassigned__") {
      cells[gf.key] = colKey;
    }
    creating.set(true);
    try {
      const ok = await props.onQuickAddCard(cells);
      if (ok) {
        newCardTitle.set("");
        addingColKey.set(null);
      }
    } finally {
      creating.set(false);
    }
  };

  return (
    <View class="flex-1 flex-col overflow-hidden" testID="tables-kanban-view">
      {/* Compact Kanban Control Bar */}
      <View class="px-5 py-2 border-b border-border/60 flex-row items-center justify-between gap-2 bg-surface/50 shrink-0">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="columns" size={13} class="tint-ink-tertiary" />
          <Text class="text-sm text-ink-secondary">
            {zh() ? "分组字段" : "Group by"}
          </Text>
          <If when={groupFieldItems().length > 0}>
            <View class="w-[152px]">
              <StyledSelect
                items={groupFieldItems()}
                value={grouped().groupField?.key ?? ""}
                accessibilityLabel={zh() ? "看板分组字段" : "Kanban group by field"}
                testID="tables-kanban-groupby-select"
                onChange={(val) => props.onGroupByFieldChange(val || null)}
              />
            </View>
          </If>
        </View>

        <If when={props.hasMoreRecords}>
          <ToneButton
            label={
              zh()
                ? `加载更多 (${props.totalRecords - props.loadedRecordCount})`
                : `Load more (${props.totalRecords - props.loadedRecordCount})`
            }
            variant="secondary"
            size="sm"
            busy={props.loadingMore}
            onPress={props.onLoadMoreRecords}
          />
        </If>
      </View>

      <Scroll class="flex-1" contentClass="p-5 flex-row gap-4 items-start">
        <Each of={grouped().columns} key={(col) => col.key}>
          {(col) => {
            const colTone = () =>
              col().key === "__unassigned__" ? null : getTagToneSpec(col().label, colorMap());
            const moveTargets = () => {
              const gf = grouped().groupField;
              if (!gf) return [];
              const opts =
                gf.options && gf.options.length > 0
                  ? gf.options
                  : grouped()
                      .columns.filter((c) => c.key !== "__unassigned__")
                      .map((c) => c.label);
              return opts.filter((opt) => opt !== col().label);
            };
            return (
              <View style={G2} class="rounded-[16px] bg-surface p-2.5 gap-2 w-[276px] shrink-0">
                <View class="flex-row items-center justify-between px-1.5 pt-1 gap-2">
                  <If
                    when={Boolean(colTone())}
                    else={<Text class="text-base font-medium text-foreground truncate">{col().label}</Text>}
                  >
                    <View class={`px-2 py-1 rounded-[6px] ${colTone()!.badgeClass}`}>
                      <Text class={`text-sm font-semibold truncate ${colTone()!.textClass}`}>
                        {col().label}
                      </Text>
                    </View>
                  </If>
                  <ToneBadge label={`${col().records.length}`} tone="neutral" />
                </View>

                <View class="gap-2">
                  <If
                    when={col().records.length > 0}
                    else={
                      <View class="py-3 items-center">
                        <Text class="text-sm text-ink-tertiary">{t("common.empty")}</Text>
                      </View>
                    }
                  >
                    <Each of={col().records} key={(r) => r.id}>
                      {(rec) => (
                        <View style={G2} class="rounded-[10px] bg-background border border-border/60 p-2.5 gap-2">
                          <Button
                            testID={`tables-kanban-card-${rec().id}`}
                            accessibilityLabel={t("tables.openRecordA11y", {
                              title: getRecordTitle(rec(), props.table.fields),
                            })}
                            class="items-start gap-1 hover:opacity-85 transition-opacity duration-150"
                            onPress={() => props.onOpenRow(rec())}
                          >
                            <Text class="text-base font-medium text-foreground">
                              {getRecordTitle(rec(), props.table.fields)}
                            </Text>
                            <If when={Boolean(rec().body_markdown?.trim())}>
                              <Text class="text-sm text-ink-secondary line-clamp-2">
                                {stripMarkdownSummary(rec().body_markdown, 72)}
                              </Text>
                            </If>
                          </Button>
                          <If when={Boolean(grouped().groupField) && moveTargets().length > 0}>
                            <View class="flex-row flex-wrap gap-1 pt-1.5 border-t border-border/70">
                              <Each of={moveTargets()} key={(opt) => `${rec().id}:${opt}`}>
                                {(opt) => (
                                  <Button
                                    testID={`tables-kanban-move-${rec().id}-${opt()}`}
                                    accessibilityLabel={t("tables.moveToA11y", { option: opt() })}
                                    style={MOTION.press}
                                    class="px-2 py-1 rounded-[6px] bg-tint-group hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
                                    onPress={() => {
                                      const gf = grouped().groupField;
                                      if (gf) props.onMoveCard(rec(), gf.key, opt());
                                    }}
                                  >
                                    <ToneIcon name="chevron-right" size={11} class="tint-ink-tertiary" />
                                    <Text class="text-sm text-ink-secondary">{opt()}</Text>
                                  </Button>
                                )}
                              </Each>
                            </View>
                          </If>
                        </View>
                      )}
                    </Each>
                  </If>
                </View>

                {/* In-column "+ Add card" inline quick creator */}
                <If
                  when={addingColKey() === col().key}
                  else={
                    <Button
                      testID={`tables-kanban-add-card-${col().key}`}
                      style={MOTION.press}
                      class="w-full h-8 px-2 rounded-[8px] flex-row items-center gap-1.5 hover:bg-tint-field active:scale-[0.98]"
                      onPress={() => {
                        newCardTitle.set("");
                        addingColKey.set(col().key);
                      }}
                    >
                      <ToneIcon name="plus" size={14} class="tint-ink-tertiary" />
                      <Text class="text-base text-ink-secondary">
                        {zh() ? "添加卡片" : "Add card"}
                      </Text>
                    </Button>
                  }
                >
                  <View class="gap-1.5 p-2 rounded-[8px] bg-background border border-outline">
                    <Input
                      testID={`tables-kanban-add-input-${col().key}`}
                      value={newCardTitle()}
                      autoFocus={true}
                      submitBehavior="submit"
                      placeholder={zh() ? "输入卡片标题后按 Enter…" : "Card title, press Enter…"}
                      class="min-h-8 px-2.5 rounded-[6px] bg-tint-field text-base text-foreground placeholder:text-ink-tertiary"
                      onCompositionChange={({ composing: c }) => composing.set(c)}
                      onChange={({ value }) => newCardTitle.set(value)}
                      onSubmit={() => void handleSubmitQuickCard(col().key)}
                    />
                    <View class="flex-row items-center justify-end gap-1">
                      <ToneButton
                        label={t("common.cancel")}
                        variant="ghost"
                        size="sm"
                        onPress={() => addingColKey.set(null)}
                      />
                      <ToneButton
                        label={t("common.add")}
                        variant="primary"
                        size="sm"
                        busy={creating()}
                        onPress={() => void handleSubmitQuickCard(col().key)}
                      />
                    </View>
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}
