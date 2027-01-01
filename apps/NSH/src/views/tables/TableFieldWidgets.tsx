/**
 * TableFieldWidgets (W20) — Compact cell badges & interactive strong-typed field editors.
 *
 * Pure contract helpers live in `./tableContract.ts` and formula/rollup evaluation lives in
 * `./tableFormulaEngine.ts` (re-exported here for backward compatibility).
 *
 * - `multi_select`: Restrained Tone UI palette badges + searchable tag picker Popover + dynamic option creation (`PATCH /fields/{id}` first)
 * - `date_range`: Canonical `{ start, end?, reminder_at? }` write + legacy string read
 * - `member`: Canonical `user_id` (or `user_id[]`) write + display-name lookup via `spaceMembers`
 * - `relation`: Canonical `{ id, label }[]` write + legacy `"Title|fdb://..."` read
 * - `rollup` / `formula`: O(1) lookup from pre-computed `computedCellMap` (zero 3x recompute) + real error tooltip/display
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  TableCellValue,
  TableField,
  TableRecord,
  TableRelationRef,
  TableSchema,
} from "../../lib/types";
import { MOTION, ToneButton, ToneIcon, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  getRecordTitle,
  type RelationLinkItem,
} from "../workspace/workspaceData";
import {
  type DateRangeValue,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  getTagToneSpec,
  memberInitial,
  normalizeMultiSelectValues,
  parseDateRangeValue,
  parseMemberEntries,
  parseRelationEntries,
  resolveExtendedFieldKind,
  resolveMemberDisplayName,
  serializeDateRangeValue,
  serializeMemberValue,
  serializeRelationRefs,
  type SpaceMemberOption,
} from "./tableContract";
import {
  type ComputedCellCacheEntry,
  evaluateFormulaExpression,
  evaluateRollupValue,
} from "./tableFormulaEngine";

// Backward-compatible re-exports for existing consumers and tests
export * from "./tableContract";
export * from "./tableFormulaEngine";

/* ── Bilingual Widget Copy ───────────────────────────────────────────── */

function widgetCopy() {
  const zh = resolvedLocale() === "zh-CN";
  return {
    addTagPlaceholder: zh ? "输入新标签后按 Enter" : "New tag, press Enter",
    pickTags: zh ? "选择或新增标签" : "Pick or add tags",
    dateStart: zh ? "开始日期" : "Start date",
    dateEnd: zh ? "结束日期" : "End date",
    reminderLabel: zh ? "截止提醒" : "Reminder",
    reminderPlaceholder: "YYYY-MM-DD HH:mm",
    pickMembers: zh ? "选择空间成员" : "Select space members",
    noMembers: zh ? "暂无空间成员" : "No space members",
    searchMember: zh ? "搜索成员…" : "Search member…",
    linkRecord: zh ? "关联跨表记录" : "Link table record",
    noTargetTable: zh ? "请先在列设置中选择目标表" : "Configure target table in field settings",
    noRecordsToLink: zh ? "目标表暂无记录" : "No records in target table",
    searchRecords: zh ? "搜索目标记录…" : "Search target records…",
    readOnlyRollup: zh ? "汇总字段（自动计算）" : "Rollup (auto-aggregated)",
    readOnlyFormula: zh ? "公式字段（自动计算）" : "Formula (auto-computed)",
    emptyValue: zh ? "空" : "Empty",
  };
}

/* ── Compact Cell Display Widget (Grid Cells & Cards) ────────────────── */

export interface TableFieldCellBadgeProps {
  field: TableField;
  record: TableRecord;
  meta?: ExtendedFieldMeta | null;
  allFields: readonly TableField[];
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  computedCellMap?: ReadonlyMap<string, ComputedCellCacheEntry>;
  onOpenRelation?: (link: RelationLinkItem) => void;
}

export function TableFieldCellBadge(props: TableFieldCellBadgeProps): JSX.Element {
  const kind = () => resolveExtendedFieldKind(props.field, props.meta);
  const rawVal = () => props.record.cells[props.field.key];
  const colorMap = () => props.meta?.optionColors ?? props.field.option_colors;
  const targetTable = () => {
    const tid = props.meta?.relationTarget ?? props.field.relation_target;
    if (!tid) return null;
    return props.siblingTables?.find((tb) => tb.id === tid) ?? null;
  };

  const cachedComputed = () =>
    props.computedCellMap?.get(`${props.record.id}:${props.field.key}`);

  return (
    <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
      {/* Multi-select with restrained Tone UI palette badges */}
      <If when={kind() === "multi_select"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={normalizeMultiSelectValues(rawVal()).slice(0, 3)}
            key={(tag, i) => `ms:${props.record.id}:${props.field.key}:${i}:${tag}`}
          >
            {(tag) => {
              const tone = () => getTagToneSpec(tag(), colorMap());
              return (
                <View class={`px-1.5 py-0.5 rounded-[5px] shrink-0 ${tone().badgeClass}`}>
                  <Text class={`text-xs font-medium truncate max-w-[96px] ${tone().textClass}`}>
                    {tag()}
                  </Text>
                </View>
              );
            }}
          </Each>
          <If when={normalizeMultiSelectValues(rawVal()).length > 3}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {`+${normalizeMultiSelectValues(rawVal()).length - 3}`}
            </Text>
          </If>
        </View>
      </If>

      {/* Date range with optional reminder icon */}
      <If when={kind() === "date_range"}>
        {(() => {
          const range = () => parseDateRangeValue(rawVal());
          return (
            <View class="flex-1 flex-row items-center gap-1.5 min-w-0">
              <If when={Boolean(range().start || range().end)}>
                <ToneIcon name="calendar" size={12} class="tint-ink-tertiary shrink-0" />
                <Text class="text-xs text-foreground tabular-nums truncate">
                  {range().start && range().end
                    ? `${range().start} ~ ${range().end}`
                    : range().start || range().end}
                </Text>
              </If>
              <If when={Boolean(range().reminder)}>
                <View class="px-1 py-0.5 rounded-[4px] bg-warning/15 flex-row items-center gap-0.5 shrink-0">
                  <ToneIcon name="bell" size={10} class="tint-warning" />
                </View>
              </If>
            </View>
          );
        })()}
      </If>

      {/* Space Member chips (resolves user_id -> display name cleanly) */}
      <If when={kind() === "member"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={parseMemberEntries(rawVal()).slice(0, 2)}
            key={(m, i) => `mem:${props.record.id}:${props.field.key}:${i}:${m.id}`}
          >
            {(entry) => {
              const display = () => resolveMemberDisplayName(entry(), props.spaceMembers);
              return (
                <View class="flex-row items-center gap-1 pl-0.5 pr-1.5 py-0.5 rounded-full bg-tint-field border border-border shrink-0">
                  <View class="h-4 w-4 rounded-full bg-tint-strong items-center justify-center">
                    <Text class="text-[10px] font-semibold text-foreground">
                      {memberInitial(display())}
                    </Text>
                  </View>
                  <Text class="text-xs text-foreground truncate max-w-[84px]">{display()}</Text>
                </View>
              );
            }}
          </Each>
          <If when={parseMemberEntries(rawVal()).length > 2}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {`+${parseMemberEntries(rawVal()).length - 2}`}
            </Text>
          </If>
        </View>
      </If>

      {/* Relation cross-table linked record chips */}
      <If when={kind() === "relation"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={parseRelationEntries(rawVal(), {
              targetTableId: props.meta?.relationTarget ?? props.field.relation_target,
              targetFields: targetTable()?.fields,
              relatedRecordsByTable: props.relatedRecordsByTable,
            }).slice(0, 2)}
            key={(l, i) => `rel:${props.record.id}:${props.field.key}:${i}:${l.raw}`}
          >
            {(link) => (
              <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border shrink-0">
                <ToneIcon name="git-branch" size={10} class="tint-ink-tertiary shrink-0" />
                <Text class="text-xs text-foreground truncate max-w-[100px]">{link().label}</Text>
              </View>
            )}
          </Each>
          <If
            when={
              parseRelationEntries(rawVal(), {
                targetTableId: props.meta?.relationTarget ?? props.field.relation_target,
                relatedRecordsByTable: props.relatedRecordsByTable,
              }).length > 2
            }
          >
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {`+${
                parseRelationEntries(rawVal(), {
                  targetTableId: props.meta?.relationTarget ?? props.field.relation_target,
                  relatedRecordsByTable: props.relatedRecordsByTable,
                }).length - 2
              }`}
            </Text>
          </If>
        </View>
      </If>

      {/* Rollup read-only aggregated badge (uses pre-computed batch cache first) */}
      <If when={kind() === "rollup"}>
        {(() => {
          const display = () =>
            cachedComputed()?.display ??
            evaluateRollupValue(
              props.record,
              props.meta,
              props.relatedRecordsByTable ?? {},
              props.allFields,
            ).display;
          return (
            <View
              testID={`tables-rollup-badge-${props.record.id}-${props.field.key}`}
              class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] bg-tint-group border border-border/80"
            >
              <ToneIcon name="sigma" size={11} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs font-medium text-foreground tabular-nums">{display()}</Text>
            </View>
          );
        })()}
      </If>

      {/* Formula read-only computed badge (uses pre-computed batch cache first + real error message) */}
      <If when={kind() === "formula"}>
        {(() => {
          const res = () => {
            const cached = cachedComputed();
            if (cached) return { ok: cached.ok, display: cached.display, error: cached.error };
            return evaluateFormulaExpression(
              props.meta?.formula?.expression ?? "",
              props.record,
              props.allFields,
            );
          };
          return (
            <View
              testID={`tables-formula-badge-${props.record.id}-${props.field.key}`}
              class={`flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] border ${
                res().ok
                  ? "bg-tint-group border-border/80"
                  : "bg-destructive/10 border-destructive/30"
              }`}
            >
              <ToneIcon
                name={res().ok ? "sparkles" : "alert-circle"}
                size={11}
                class={res().ok ? "tint-ink-secondary shrink-0" : "tint-destructive shrink-0"}
              />
              <Text
                class={`text-xs font-medium tabular-nums truncate ${
                  res().ok ? "text-foreground" : "text-destructive"
                }`}
              >
                {res().display}
              </Text>
            </View>
          );
        })()}
      </If>
    </View>
  );
}

/* ── Full Interactive Field Editor Widget (Row-as-Page & Popover) ────── */

export interface TableFieldWidgetEditorProps {
  spaceId: string;
  field: TableField;
  record: TableRecord;
  value: TableCellValue | undefined;
  meta?: ExtendedFieldMeta | null;
  allFields: readonly TableField[];
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  computedCellMap?: ReadonlyMap<string, ComputedCellCacheEntry>;
  onEnsureRelatedRecords?: (tableId: string) => void;
  /** Called before assigning a newly typed option in `select`/`multi_select` so backend `PATCH /fields/{id}` registers it first. */
  onEnsureFieldOption?: (field: TableField, optionLabel: string) => Promise<boolean>;
  onValueChange: (fieldKey: string, value: TableCellValue) => void;
  onOpenRelation?: (link: RelationLinkItem) => void;
}

export function TableFieldWidgetEditor(props: TableFieldWidgetEditorProps): JSX.Element {
  const kind = computed<ExtendedFieldKind>(() =>
    resolveExtendedFieldKind(props.field, props.meta),
  );
  const copy = () => widgetCopy();
  const colorMap = () => props.meta?.optionColors ?? props.field.option_colors;

  // Popover open signals (strictly controlled via onOpenChange ONLY — zero trigger onPress!)
  const tagPickerOpen = signal<boolean>(false);
  const newTagDraft = signal<string>("");
  const tagComposing = signal<boolean>(false);
  const addingTag = signal<boolean>(false);
  const memberPickerOpen = signal<boolean>(false);
  const memberSearch = signal<string>("");
  const relationPickerOpen = signal<boolean>(false);
  const relationSearch = signal<string>("");

  // Multi-select helpers
  const currentTags = computed<string[]>(() => normalizeMultiSelectValues(props.value));
  const availableTags = computed<string[]>(() => {
    const merged = new Set<string>([
      ...(props.field.options ?? []),
      ...(props.meta?.options ?? []),
      ...currentTags(),
    ]);
    return [...merged];
  });

  const toggleTag = (tag: string) => {
    const cur = currentTags();
    const next = cur.includes(tag) ? cur.filter((tItem) => tItem !== tag) : [...cur, tag];
    props.onValueChange(props.field.key, next);
  };

  const addDraftTag = async () => {
    const clean = newTagDraft().trim();
    if (!clean || addingTag()) return;
    const knownOptions = new Set<string>([
      ...(props.field.options ?? []),
      ...(props.meta?.options ?? []),
    ]);
    if (!knownOptions.has(clean) && props.onEnsureFieldOption) {
      addingTag.set(true);
      try {
        const ok = await props.onEnsureFieldOption(props.field, clean);
        if (!ok) return;
      } finally {
        addingTag.set(false);
      }
    }
    if (!currentTags().includes(clean)) {
      props.onValueChange(props.field.key, [...currentTags(), clean]);
    }
    newTagDraft.set("");
  };

  // Date range helpers (writes canonical `{ start, end?, reminder_at? }` object)
  const dateRange = computed<DateRangeValue>(() => parseDateRangeValue(props.value));
  const updateDateRange = (patch: Partial<DateRangeValue>) => {
    const next: DateRangeValue = {
      ...dateRange(),
      ...patch,
    };
    props.onValueChange(props.field.key, serializeDateRangeValue(next));
  };

  // Member helpers (writes canonical `user_id` or `user_id[]`, renders display name)
  const currentMemberEntries = computed(() => parseMemberEntries(props.value));
  const currentMemberIds = computed<string[]>(() => currentMemberEntries().map((m) => m.id));
  const filteredMembers = computed<SpaceMemberOption[]>(() => {
    const q = memberSearch().trim().toLowerCase();
    const pool = props.spaceMembers ?? [];
    if (!q) return [...pool];
    return pool.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.email && m.email.toLowerCase().includes(q)),
    );
  });

  const isMemberPicked = (member: SpaceMemberOption): boolean =>
    currentMemberIds().includes(member.id) ||
    currentMemberIds().some((id) => id.toLowerCase() === member.name.toLowerCase());

  const toggleMember = (member: SpaceMemberOption) => {
    const cur = currentMemberIds();
    const allowMulti = Boolean(props.meta?.allowMultipleMembers);
    let nextIds: string[];
    if (isMemberPicked(member)) {
      nextIds = cur.filter(
        (m) => m !== member.id && m.toLowerCase() !== member.name.toLowerCase(),
      );
    } else if (allowMulti) {
      nextIds = [...cur, member.id];
    } else {
      nextIds = [member.id];
    }
    props.onValueChange(props.field.key, serializeMemberValue(nextIds, allowMulti));
    if (!allowMulti) memberPickerOpen.set(false);
  };

  // Relation cross-table helpers (writes canonical `{ id, label }[]`, reads legacy `Label|fdb://...`)
  const targetTable = computed<TableSchema | null>(() => {
    const targetRef = props.meta?.relationTarget ?? props.field.relation_target ?? "";
    const siblings = props.siblingTables ?? [];
    if (targetRef) {
      const exact = siblings.find(
        (tb) => tb.id === targetRef || tb.name.toLowerCase() === targetRef.toLowerCase(),
      );
      if (exact) return exact;
    }
    return siblings[0] ?? null;
  });

  const currentRelationLinks = computed(() =>
    parseRelationEntries(props.value, {
      spaceId: props.spaceId,
      targetTableId: targetTable()?.id ?? props.meta?.relationTarget ?? props.field.relation_target,
      targetFields: targetTable()?.fields,
      relatedRecordsByTable: props.relatedRecordsByTable,
    }),
  );

  const targetTableRecords = computed<readonly TableRecord[]>(() => {
    const tb = targetTable();
    if (!tb) return [];
    const pool = props.relatedRecordsByTable?.[tb.id] ?? [];
    const q = relationSearch().trim().toLowerCase();
    if (!q) return pool;
    return pool.filter((rec) =>
      getRecordTitle(rec, tb.fields).toLowerCase().includes(q),
    );
  });

  const isRecordLinked = (recId: string): boolean =>
    currentRelationLinks().some((link) => link.recordId === recId || link.raw === recId);

  const toCanonicalRelationRefs = (links: readonly { recordId?: string | null; raw: string; label: string }[]): TableRelationRef[] =>
    links
      .map((l) => ({
        id: l.recordId || l.raw,
        label: l.label,
      }))
      .filter((r) => Boolean(r.id));

  const toggleRelationRecord = (rec: TableRecord) => {
    const tb = targetTable();
    if (!tb) return;
    const links = currentRelationLinks();
    if (isRecordLinked(rec.id)) {
      const remaining = toCanonicalRelationRefs(
        links.filter((l) => l.recordId !== rec.id && l.raw !== rec.id),
      );
      props.onValueChange(props.field.key, serializeRelationRefs(remaining));
    } else {
      const nextRefs: TableRelationRef[] = [
        ...toCanonicalRelationRefs(links),
        { id: rec.id, label: getRecordTitle(rec, tb.fields) },
      ];
      props.onValueChange(props.field.key, serializeRelationRefs(nextRefs));
    }
  };

  return (
    <View class="gap-1.5" testID={`tables-field-widget-${props.field.key}`}>
      {/* 1. Multi-select palette badges + tag picker Popover */}
      <If when={kind() === "multi_select"}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={currentTags()} key={(tag) => `sel:${props.field.key}:${tag}`}>
            {(tag) => {
              const tone = () => getTagToneSpec(tag(), colorMap());
              return (
                <View class={`flex-row items-center gap-1 pl-2 pr-1 py-0.5 rounded-[6px] ${tone().badgeClass}`}>
                  <Text class={`text-xs font-medium ${tone().textClass}`}>{tag()}</Text>
                  <Button
                    testID={`tables-ms-remove-${props.field.key}-${tag()}`}
                    accessibilityLabel={t("common.delete")}
                    class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                    onPress={() => toggleTag(tag())}
                  >
                    <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                  </Button>
                </View>
              );
            }}
          </Each>

          <Popover
            open={tagPickerOpen()}
            placement="bottom"
            align="start"
            offset={4}
            closeOnEscape={true}
            closeOnPressOutside={true}
            popupStyle={MOTION.popover}
            popupClass="w-[240px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-2"
            onOpenChange={({ open }) => tagPickerOpen.set(open)}
            onCancel={() => tagPickerOpen.set(false)}
            trigger={
              <Button
                testID={`tables-ms-picker-btn-${props.field.key}`}
                accessibilityLabel={copy().pickTags}
                style={MOTION.press}
                class="h-6 px-2 rounded-[6px] border border-border bg-tint-group hover:bg-tint-field flex-row items-center gap-1 active:scale-[0.96]"
              >
                <ToneIcon name="plus" size={11} class="tint-ink-secondary" />
                <Text class="text-xs text-ink-secondary">{copy().pickTags}</Text>
              </Button>
            }
          >
            <View class="gap-2" testID={`tables-ms-picker-menu-${props.field.key}`}>
              <View class="flex-row items-center gap-1">
                <Input
                  testID={`tables-ms-new-tag-${props.field.key}`}
                  value={newTagDraft()}
                  placeholder={copy().addTagPlaceholder}
                  submitBehavior="submit"
                  class="flex-1 h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                  onCompositionChange={({ composing }) => tagComposing.set(composing)}
                  onChange={({ value }) => newTagDraft.set(value)}
                  onSubmit={() => {
                    if (tagComposing()) return;
                    void addDraftTag();
                  }}
                />
                <ToneButton
                  label="+"
                  variant="secondary"
                  size="sm"
                  busy={addingTag()}
                  testID={`tables-ms-new-tag-add-${props.field.key}`}
                  onPress={() => void addDraftTag()}
                />
              </View>
              <View class="flex-row flex-wrap gap-1">
                <Each of={availableTags()} key={(opt) => `opt:${props.field.key}:${opt}`}>
                  {(opt) => {
                    const picked = () => currentTags().includes(opt());
                    const tone = () => getTagToneSpec(opt(), colorMap());
                    return (
                      <Button
                        testID={`tables-ms-opt-${props.field.key}-${opt()}`}
                        selected={picked()}
                        style={MOTION.press}
                        class={`px-2 py-0.5 rounded-[6px] flex-row items-center gap-1 active:scale-[0.96] ${tone().badgeClass}`}
                        onPress={() => toggleTag(opt())}
                      >
                        <Text class={`text-xs font-medium ${tone().textClass}`}>{opt()}</Text>
                        <If when={picked()}>
                          <ToneIcon name="check" size={10} class="tint-foreground" />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
              <View class="flex-row justify-end pt-1 border-t border-border">
                <ToneButton
                  label={t("common.close")}
                  variant="ghost"
                  size="sm"
                  testID={`tables-ms-picker-done-${props.field.key}`}
                  onPress={() => tagPickerOpen.set(false)}
                />
              </View>
            </View>
          </Popover>
        </View>
      </If>

      {/* 2. Date range (start + end + optional reminder -> canonical object write) */}
      <If when={kind() === "date_range"}>
        <View class="gap-1.5" testID={`tables-daterange-${props.field.key}`}>
          <View class="flex-row items-center gap-1.5">
            <ToneInput
              class="flex-1"
              value={dateRange().start}
              placeholder={`${copy().dateStart} (YYYY-MM-DD)`}
              testID={`tables-daterange-start-${props.field.key}`}
              onChange={(v) => updateDateRange({ start: v })}
            />
            <Text class="text-xs text-ink-tertiary">~</Text>
            <ToneInput
              class="flex-1"
              value={dateRange().end}
              placeholder={`${copy().dateEnd} (YYYY-MM-DD)`}
              testID={`tables-daterange-end-${props.field.key}`}
              onChange={(v) => updateDateRange({ end: v })}
            />
          </View>
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="bell" size={12} class="tint-ink-tertiary shrink-0" />
            <ToneInput
              class="flex-1"
              value={dateRange().reminder ?? ""}
              placeholder={`${copy().reminderLabel} (${copy().reminderPlaceholder})`}
              testID={`tables-daterange-reminder-${props.field.key}`}
              onChange={(v) => updateDateRange({ reminder: v })}
            />
          </View>
        </View>
      </If>

      {/* 3. Space Member picker & chip (writes user_id, displays name) */}
      <If when={kind() === "member"}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={currentMemberEntries()} key={(m) => `mchip:${props.field.key}:${m.id}`}>
            {(entry) => {
              const display = () => resolveMemberDisplayName(entry(), props.spaceMembers);
              return (
                <View class="flex-row items-center gap-1 pl-1 pr-1.5 py-0.5 rounded-full bg-tint-field border border-border">
                  <View class="h-4 w-4 rounded-full bg-tint-strong items-center justify-center">
                    <Text class="text-[10px] font-semibold text-foreground">
                      {memberInitial(display())}
                    </Text>
                  </View>
                  <Text class="text-xs text-foreground">{display()}</Text>
                  <Button
                    accessibilityLabel={t("common.delete")}
                    class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                    onPress={() => {
                      const next = currentMemberIds().filter((x) => x !== entry().id);
                      props.onValueChange(
                        props.field.key,
                        serializeMemberValue(next, Boolean(props.meta?.allowMultipleMembers)),
                      );
                    }}
                  >
                    <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                  </Button>
                </View>
              );
            }}
          </Each>

          <Popover
            open={memberPickerOpen()}
            placement="bottom"
            align="start"
            offset={4}
            closeOnEscape={true}
            closeOnPressOutside={true}
            popupStyle={MOTION.popover}
            popupClass="w-[240px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
            onOpenChange={({ open }) => memberPickerOpen.set(open)}
            onCancel={() => memberPickerOpen.set(false)}
            trigger={
              <Button
                testID={`tables-member-picker-btn-${props.field.key}`}
                accessibilityLabel={copy().pickMembers}
                style={MOTION.press}
                class="h-6 px-2 rounded-[6px] border border-border bg-tint-group hover:bg-tint-field flex-row items-center gap-1 active:scale-[0.96]"
              >
                <ToneIcon name="users" size={11} class="tint-ink-secondary" />
                <Text class="text-xs text-ink-secondary">{copy().pickMembers}</Text>
              </Button>
            }
          >
            <View class="gap-1.5" testID={`tables-member-picker-menu-${props.field.key}`}>
              <Input
                value={memberSearch()}
                placeholder={copy().searchMember}
                class="h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                onChange={({ value }) => memberSearch.set(value)}
              />
              <If
                when={filteredMembers().length > 0}
                else={<Text class="text-xs text-ink-tertiary px-1 py-2">{copy().noMembers}</Text>}
              >
                <Scroll class="max-h-[180px]" contentClass="gap-0.5">
                  <Each of={filteredMembers()} key={(m) => m.id}>
                    {(member) => {
                      const picked = () => isMemberPicked(member());
                      return (
                        <Button
                          testID={`tables-member-opt-${props.field.key}-${member().id}`}
                          class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field"
                          onPress={() => toggleMember(member())}
                        >
                          <View class="flex-row items-center gap-2 min-w-0 flex-1">
                            <View class="h-5 w-5 rounded-full bg-tint-strong items-center justify-center shrink-0">
                              <Text class="text-[10px] font-semibold text-foreground">
                                {memberInitial(member().name)}
                              </Text>
                            </View>
                            <View class="min-w-0 flex-1">
                              <Text class="text-xs font-medium text-foreground truncate">
                                {member().name}
                              </Text>
                              <If when={Boolean(member().email)}>
                                <Text class="text-[11px] text-ink-tertiary truncate">
                                  {member().email ?? ""}
                                </Text>
                              </If>
                            </View>
                          </View>
                          <If when={picked()}>
                            <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                          </If>
                        </Button>
                      );
                    }}
                  </Each>
                </Scroll>
              </If>
            </View>
          </Popover>
        </View>
      </If>

      {/* 4. Cross-Table Relation Record Selector (writes clean `{ id, label }[]`) */}
      <If when={kind() === "relation"}>
        <View class="gap-1.5">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each
              of={currentRelationLinks()}
              key={(l, idx) => `${props.field.key}:${idx}:${l.raw}`}
            >
              {(link, idx) => (
                <View class="flex-row items-center gap-1 pl-2 pr-1 py-0.5 rounded-[6px] bg-tint-field border border-border">
                  <Button
                    testID={`tables-relation-chip-${props.field.key}-${idx()}`}
                    accessibilityLabel={t("tables.relationOpenA11y", { label: link().label })}
                    style={MOTION.press}
                    class="flex-row items-center gap-1 hover:opacity-80 active:scale-[0.97]"
                    onPress={() => props.onOpenRelation?.(link())}
                  >
                    <ToneIcon name="git-branch" size={11} class="tint-ink-tertiary" />
                    <Text class="text-xs text-foreground">{link().label}</Text>
                    <ToneIcon name="chevron-right" size={10} class="tint-ink-tertiary" />
                  </Button>
                  <Button
                    accessibilityLabel={t("common.delete")}
                    class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                    onPress={() => {
                      const remaining = toCanonicalRelationRefs(
                        currentRelationLinks().filter((_, i) => i !== idx()),
                      );
                      props.onValueChange(props.field.key, serializeRelationRefs(remaining));
                    }}
                  >
                    <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                  </Button>
                </View>
              )}
            </Each>

            <Popover
              open={relationPickerOpen()}
              placement="bottom"
              align="start"
              offset={4}
              closeOnEscape={true}
              closeOnPressOutside={true}
              popupStyle={MOTION.popover}
              popupClass="w-[268px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
              onOpenChange={({ open }) => {
                relationPickerOpen.set(open);
                if (open && targetTable()) {
                  props.onEnsureRelatedRecords?.(targetTable()!.id);
                }
              }}
              onCancel={() => relationPickerOpen.set(false)}
              trigger={
                <Button
                  testID={`tables-relation-picker-btn-${props.field.key}`}
                  accessibilityLabel={copy().linkRecord}
                  style={MOTION.press}
                  class="h-6 px-2 rounded-[6px] border border-border bg-tint-group hover:bg-tint-field flex-row items-center gap-1 active:scale-[0.96]"
                >
                  <ToneIcon name="plus" size={11} class="tint-ink-secondary" />
                  <Text class="text-xs text-ink-secondary">{copy().linkRecord}</Text>
                </Button>
              }
            >
              <View class="gap-1.5" testID={`tables-relation-picker-menu-${props.field.key}`}>
                <If
                  when={Boolean(targetTable())}
                  else={<Text class="text-xs text-ink-tertiary p-1">{copy().noTargetTable}</Text>}
                >
                  <View class="flex-row items-center gap-1.5 px-1">
                    <ToneIcon name="table-2" size={12} class="tint-ink-tertiary" />
                    <Text class="text-xs font-medium text-ink-secondary truncate">
                      {targetTable()?.name ?? ""}
                    </Text>
                  </View>
                  <Input
                    value={relationSearch()}
                    placeholder={copy().searchRecords}
                    class="h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                    onChange={({ value }) => relationSearch.set(value)}
                  />
                  <If
                    when={targetTableRecords().length > 0}
                    else={
                      <Text class="text-xs text-ink-tertiary px-1 py-2">
                        {copy().noRecordsToLink}
                      </Text>
                    }
                  >
                    <Scroll class="max-h-[200px]" contentClass="gap-0.5">
                      <Each of={[...targetTableRecords()]} key={(r) => r.id}>
                        {(rec) => {
                          const linked = () => isRecordLinked(rec().id);
                          return (
                            <Button
                              testID={`tables-relation-pick-${props.field.key}-${rec().id}`}
                              class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field"
                              onPress={() => toggleRelationRecord(rec())}
                            >
                              <Text class="text-xs text-foreground truncate flex-1">
                                {getRecordTitle(rec(), targetTable()?.fields ?? [])}
                              </Text>
                              <If when={linked()}>
                                <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                              </If>
                            </Button>
                          );
                        }}
                      </Each>
                    </Scroll>
                  </If>
                </If>
              </View>
            </Popover>
          </View>
        </View>
      </If>

      {/* 5. Rollup Read-Only Display */}
      <If when={kind() === "rollup"}>
        <View class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] bg-tint-group border border-border/70">
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="sigma" size={13} class="tint-ink-secondary" />
            <Text class="text-sm font-semibold text-foreground tabular-nums">
              {props.computedCellMap?.get(`${props.record.id}:${props.field.key}`)?.display ??
                evaluateRollupValue(
                  props.record,
                  props.meta,
                  props.relatedRecordsByTable ?? {},
                  props.allFields,
                ).display}
            </Text>
          </View>
          <Text class="text-xs text-ink-tertiary">{copy().readOnlyRollup}</Text>
        </View>
      </If>

      {/* 6. Formula Read-Only Display */}
      <If when={kind() === "formula"}>
        {(() => {
          const res = () => {
            const cached = props.computedCellMap?.get(`${props.record.id}:${props.field.key}`);
            if (cached) return { ok: cached.ok, display: cached.display, error: cached.error };
            return evaluateFormulaExpression(
              props.meta?.formula?.expression ?? "",
              props.record,
              props.allFields,
            );
          };
          return (
            <View class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] bg-tint-group border border-border/70">
              <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                <ToneIcon
                  name={res().ok ? "sparkles" : "alert-circle"}
                  size={13}
                  class={res().ok ? "tint-ink-secondary shrink-0" : "tint-destructive shrink-0"}
                />
                <Text
                  class={`text-sm font-semibold tabular-nums truncate ${
                    res().ok ? "text-foreground" : "text-destructive"
                  }`}
                >
                  {res().display}
                </Text>
              </View>
              <Text class="text-xs text-ink-tertiary shrink-0">{copy().readOnlyFormula}</Text>
            </View>
          );
        })()}
      </If>

      {/* 7. Core fallback fields: boolean, select */}
      <If when={kind() === "boolean"}>
        <ToneButton
          label={Boolean(props.value) ? t("common.yes") : t("common.no")}
          variant="secondary"
          size="sm"
          selected={Boolean(props.value)}
          onPress={() => props.onValueChange(props.field.key, !Boolean(props.value))}
        />
      </If>

      <If when={kind() === "select" && (props.field.options?.length ?? 0) > 0}>
        <StyledSelect
          items={[
            { value: "__empty__", title: t("common.noneSelected") },
            ...(props.field.options ?? []).map((opt) => ({ value: opt, title: opt })),
          ]}
          value={typeof props.value === "string" && props.value ? props.value : "__empty__"}
          accessibilityLabel={props.field.name}
          onChange={(v) => {
            const next = !v || v === "__empty__" ? null : v;
            props.onValueChange(props.field.key, next);
          }}
        />
      </If>
    </View>
  );
}
