/**
 * TableFilterSortBar (W21) — Advanced AND/OR Filter Group builder, multi-level sort rules,
 * and collapsible Group-By configuration persisted into `views_json` via `saveTableViews`.
 *
 * Strictly obeys Tone UI 90/9/1, zero Emoji, and preserves legacy quick-filter testIDs
 * (`tables-search-input`, `tables-filter-field-select`, `tables-filter-value-input`).
 */
import { computed, type JSX, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableField, TableRecord, TableSavedView } from "../../lib/types";
import { MOTION, ToneButton, ToneIcon, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  formatCellValue,
  type TableFilterCondition,
  type TableFilterGroup,
  type TableFilterOperator,
  type TableGroupByConfig,
  type TableSortRule,
} from "../workspace/workspaceData";

export interface ExtendedTableSavedView extends TableSavedView {
  filter_group?: TableFilterGroup | null;
  sorts?: TableSortRule[];
  group_by?: TableGroupByConfig | null;
  frozen_columns?: string[];
  hidden_columns?: string[];
}

export interface TableGroupedSection {
  key: string;
  label: string;
  records: TableRecord[];
  collapsed: boolean;
}

const FILTER_OPERATORS: readonly TableFilterOperator[] = [
  "contains",
  "not_contains",
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_empty",
  "is_not_empty",
  "in",
] as const;

export function isNestedFilterGroup(
  item: TableFilterCondition | TableFilterGroup,
): item is TableFilterGroup {
  return (
    "conditions" in item &&
    Array.isArray(item.conditions) &&
    (item.op === "and" || item.op === "or")
  );
}

export function createEmptyFilterCondition(fields: readonly TableField[]): TableFilterCondition {
  return {
    field: fields[0]?.key ?? "title",
    op: "contains",
    value: "",
  };
}

export function createEmptyFilterGroup(
  op: "and" | "or" = "and",
  fields: readonly TableField[] = [],
): TableFilterGroup {
  return {
    op,
    conditions: fields.length > 0 ? [createEmptyFilterCondition(fields)] : [],
  };
}

export function countFilterConditions(group: TableFilterGroup | null | undefined): number {
  if (!group) return 0;
  let total = 0;
  for (const entry of group.conditions) {
    total += isNestedFilterGroup(entry) ? countFilterConditions(entry) : 1;
  }
  return total;
}

export function toggleGroupCollapsed(
  groupBy: TableGroupByConfig,
  groupKey: string,
): TableGroupByConfig {
  const prev = new Set(groupBy.collapsed_groups ?? []);
  if (prev.has(groupKey)) prev.delete(groupKey);
  else prev.add(groupKey);
  return {
    field: groupBy.field,
    collapsed_groups: [...prev],
  };
}

/**
 * Groups filtered/sorted records by `groupBy.field` and marks collapsed sections.
 */
export function groupRecordsByConfig(
  records: readonly TableRecord[],
  fields: readonly TableField[],
  groupBy: TableGroupByConfig | null | undefined,
): TableGroupedSection[] {
  if (!groupBy?.field) return [];
  const field = fields.find((f) => f.key === groupBy.field);
  if (!field) return [];

  const collapsedSet = new Set(groupBy.collapsed_groups ?? []);
  const buckets = new Map<string, TableRecord[]>();
  const emptyKey = "__empty__";

  if (field.options && field.options.length > 0) {
    for (const opt of field.options) {
      buckets.set(opt, []);
    }
  }

  for (const rec of records) {
    const raw = rec.cells[field.key];
    let key = emptyKey;
    if (Array.isArray(raw)) {
      key = raw.length > 0 ? String(raw[0]).trim() || emptyKey : emptyKey;
    } else if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      key = field.type === "boolean" ? (raw ? "true" : "false") : formatCellValue(field, raw);
    }
    const list = buckets.get(key) ?? [];
    list.push(rec);
    buckets.set(key, list);
  }

  const zh = resolvedLocale() === "zh-CN";
  const sections: TableGroupedSection[] = [];
  for (const [key, list] of buckets.entries()) {
    if (key === emptyKey) continue;
    const label =
      field.type === "boolean"
        ? key === "true"
          ? t("common.yes")
          : t("common.no")
        : key;
    sections.push({
      key,
      label,
      records: list,
      collapsed: collapsedSet.has(key),
    });
  }

  const emptyList = buckets.get(emptyKey);
  if (emptyList && emptyList.length > 0) {
    sections.push({
      key: emptyKey,
      label: zh ? "未分组" : "Ungrouped",
      records: emptyList,
      collapsed: collapsedSet.has(emptyKey),
    });
  }

  return sections;
}

/** Merges server/local advanced view fields cleanly without losing base TableSavedView properties. */
export function normalizeExtendedSavedView(raw: unknown, fallbackIndex = 0): ExtendedTableSavedView | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return null;
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id : `sv-${fallbackIndex}`;
  const rawMode = obj.viewMode ?? obj.kind;
  const viewMode: TableSavedView["viewMode"] =
    rawMode === "grid" || rawMode === "kanban" || rawMode === "gallery" || rawMode === "calendar"
      ? rawMode
      : "grid";
  const filterField =
    typeof obj.filterField === "string"
      ? obj.filterField
      : typeof obj.filter_field === "string"
        ? obj.filter_field
        : "__all__";
  const filterValue =
    typeof obj.filterValue === "string"
      ? obj.filterValue
      : typeof obj.filter_value === "string"
        ? obj.filter_value
        : "";
  const searchQuery = typeof obj.searchQuery === "string" ? obj.searchQuery : "";
  const sortKey =
    typeof obj.sortKey === "string"
      ? obj.sortKey
      : typeof obj.sort_field === "string"
        ? obj.sort_field
        : null;
  const rawDir = obj.sortDirection ?? obj.sort_dir;
  const sortDirection: TableSavedView["sortDirection"] =
    rawDir === "ascending" || rawDir === "asc"
      ? "ascending"
      : rawDir === "descending" || rawDir === "desc"
        ? "descending"
        : null;

  const filter_group =
    obj.filter_group && typeof obj.filter_group === "object"
      ? (obj.filter_group as TableFilterGroup)
      : null;
  const sorts = Array.isArray(obj.sorts)
    ? (obj.sorts as TableSortRule[]).filter(
        (s) => s && typeof s.field === "string" && (s.dir === "asc" || s.dir === "desc"),
      )
    : [];
  const group_by =
    obj.group_by && typeof obj.group_by === "object" && typeof (obj.group_by as TableGroupByConfig).field === "string"
      ? (obj.group_by as TableGroupByConfig)
      : null;
  const frozen_columns = Array.isArray(obj.frozen_columns)
    ? obj.frozen_columns.filter((k): k is string => typeof k === "string")
    : undefined;
  const hidden_columns = Array.isArray(obj.hidden_columns)
    ? obj.hidden_columns.filter((k): k is string => typeof k === "string")
    : undefined;

  return {
    id,
    name,
    viewMode,
    filterField,
    filterValue,
    searchQuery,
    sortKey,
    sortDirection,
    filter_group,
    sorts,
    group_by,
    frozen_columns,
    hidden_columns,
  };
}

function operatorLabel(op: TableFilterOperator): string {
  const zh = resolvedLocale() === "zh-CN";
  switch (op) {
    case "eq":
      return zh ? "等于" : "Equals";
    case "neq":
      return zh ? "不等于" : "Not equals";
    case "contains":
      return zh ? "包含" : "Contains";
    case "not_contains":
      return zh ? "不包含" : "Does not contain";
    case "gt":
      return zh ? "大于" : "Greater than";
    case "gte":
      return zh ? "大于等于" : "At least";
    case "lt":
      return zh ? "小于" : "Less than";
    case "lte":
      return zh ? "小于等于" : "At most";
    case "is_empty":
      return zh ? "为空" : "Is empty";
    case "is_not_empty":
      return zh ? "不为空" : "Is not empty";
    case "in":
      return zh ? "属于列表" : "In list";
  }
}

function filterCopy() {
  const zh = resolvedLocale() === "zh-CN";
  return {
    filtersTitle: zh ? "复合筛选" : "Filters",
    sortsTitle: zh ? "多级排序" : "Sorts",
    groupByTitle: zh ? "分组" : "Group by",
    noGroup: zh ? "不分组" : "None",
    andLabel: zh ? "且 (AND)" : "AND",
    orLabel: zh ? "或 (OR)" : "OR",
    addCondition: zh ? "+ 条件" : "+ Condition",
    addSubGroup: zh ? "+ 嵌套组" : "+ Group",
    addSort: zh ? "+ 排序" : "+ Sort",
    asc: zh ? "升序" : "Asc",
    desc: zh ? "降序" : "Desc",
    valuePlaceholder: zh ? "输入值…" : "Value…",
    saveViewConfig: zh ? "保存至当前视图" : "Persist to view",
    clearAll: zh ? "重置全部" : "Reset all",
    subGroupLabel: zh ? "条件组" : "Sub-group",
  };
}

export interface TableFilterSortBarProps {
  fields: readonly TableField[];
  searchRaw: string;
  filterFieldKey: string;
  filterValueRaw: string;
  filterGroup: TableFilterGroup | null;
  sorts: readonly TableSortRule[];
  groupBy: TableGroupByConfig | null;
  hasActiveSavedView: boolean;
  onSearchChange: (raw: string) => void;
  onSearchCommit: (committed: string) => void;
  onFilterFieldChange: (fieldKey: string) => void;
  onFilterValueChange: (raw: string) => void;
  onFilterValueCommit: (committed: string) => void;
  onFilterGroupChange: (next: TableFilterGroup | null) => void;
  onSortsChange: (next: TableSortRule[]) => void;
  onGroupByChange: (next: TableGroupByConfig | null) => void;
  onPersistToView: () => void;
  onResetAll: () => void;
}

export function TableFilterSortBar(props: TableFilterSortBarProps): JSX.Element {
  const copy = () => filterCopy();

  const fieldSelectItems = computed<SelectItem[]>(() =>
    props.fields.map((f) => ({ value: f.key, title: f.name })),
  );

  const quickFieldSelectItems = computed<SelectItem[]>(() => [
    { value: "__all__", title: t("tables.allFields") },
    ...fieldSelectItems(),
  ]);

  const groupBySelectItems = computed<SelectItem[]>(() => [
    { value: "__none__", title: copy().noGroup },
    ...fieldSelectItems(),
  ]);

  const operatorItems = computed<SelectItem[]>(() =>
    FILTER_OPERATORS.map((op) => ({ value: op, title: operatorLabel(op) })),
  );

  const hasAnyActiveFilter = computed<boolean>(() =>
    Boolean(
      props.searchRaw ||
        props.filterValueRaw ||
        props.filterFieldKey !== "__all__" ||
        countFilterConditions(props.filterGroup) > 0 ||
        props.sorts.length > 0 ||
        props.groupBy?.field,
    ),
  );

  const ensureGroup = (): TableFilterGroup =>
    props.filterGroup ?? { op: "and", conditions: [] };

  const handleToggleRootOp = () => {
    const cur = ensureGroup();
    props.onFilterGroupChange({
      ...cur,
      op: cur.op === "and" ? "or" : "and",
    });
  };

  const handleAddCondition = () => {
    const cur = ensureGroup();
    props.onFilterGroupChange({
      ...cur,
      conditions: [...cur.conditions, createEmptyFilterCondition(props.fields)],
    });
  };

  const handleAddSubGroup = () => {
    const cur = ensureGroup();
    const sub: TableFilterGroup = createEmptyFilterGroup(
      cur.op === "and" ? "or" : "and",
      props.fields,
    );
    props.onFilterGroupChange({
      ...cur,
      conditions: [...cur.conditions, sub],
    });
  };

  const updateConditionAt = (idx: number, patch: Partial<TableFilterCondition>) => {
    const cur = props.filterGroup;
    if (!cur) return;
    const nextConditions = cur.conditions.map((entry, i) => {
      if (i !== idx || isNestedFilterGroup(entry)) return entry;
      return { ...entry, ...patch };
    });
    props.onFilterGroupChange({ ...cur, conditions: nextConditions });
  };

  const removeEntryAt = (idx: number) => {
    const cur = props.filterGroup;
    if (!cur) return;
    const nextConditions = cur.conditions.filter((_, i) => i !== idx);
    props.onFilterGroupChange(nextConditions.length > 0 ? { ...cur, conditions: nextConditions } : null);
  };

  const updateSubGroupAt = (idx: number, updater: (sub: TableFilterGroup) => TableFilterGroup | null) => {
    const cur = props.filterGroup;
    if (!cur) return;
    const nextConditions: Array<TableFilterCondition | TableFilterGroup> = [];
    for (let i = 0; i < cur.conditions.length; i += 1) {
      const entry = cur.conditions[i];
      if (i === idx && isNestedFilterGroup(entry)) {
        const updated = updater(entry);
        if (updated && updated.conditions.length > 0) nextConditions.push(updated);
      } else {
        nextConditions.push(entry);
      }
    }
    props.onFilterGroupChange(nextConditions.length > 0 ? { ...cur, conditions: nextConditions } : null);
  };

  const handleAddSort = () => {
    const used = new Set(props.sorts.map((s) => s.field));
    const nextField = props.fields.find((f) => !used.has(f.key)) ?? props.fields[0];
    if (!nextField) return;
    props.onSortsChange([...props.sorts, { field: nextField.key, dir: "asc" }]);
  };

  const handleUpdateSort = (idx: number, patch: Partial<TableSortRule>) => {
    props.onSortsChange(
      props.sorts.map((rule, i) => (i === idx ? { ...rule, ...patch } : rule)),
    );
  };

  const handleMoveSort = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= props.sorts.length) return;
    const next = [...props.sorts];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    props.onSortsChange(next);
  };

  const handleRemoveSort = (idx: number) => {
    props.onSortsChange(props.sorts.filter((_, i) => i !== idx));
  };

  return (
    <View
      class="flex-col gap-2 px-5 py-2.5 border-b border-border bg-surface"
      testID="tables-adv-filter-bar"
    >
      {/* Row 1: Quick Search + Legacy Field Filter + Group-By + Action Buttons */}
      <View class="flex-row flex-wrap items-center gap-2">
        <ToneInput
          class="w-[200px]"
          value={props.searchRaw}
          placeholder={t("tables.filterPlaceholder")}
          autoFocus={true}
          testID="tables-search-input"
          onChange={props.onSearchChange}
          onCommittedChange={props.onSearchCommit}
        />

        <View class="w-[140px]">
          <StyledSelect
            items={quickFieldSelectItems()}
            value={props.filterFieldKey}
            accessibilityLabel={t("tables.filterByFieldA11y")}
            testID="tables-filter-field-select"
            onChange={(value) => props.onFilterFieldChange(value ?? "__all__")}
          />
        </View>

        <If when={props.filterFieldKey !== "__all__"}>
          <ToneInput
            class="w-[156px]"
            value={props.filterValueRaw}
            placeholder={t("tables.matchValuePlaceholder")}
            testID="tables-filter-value-input"
            onChange={props.onFilterValueChange}
            onCommittedChange={props.onFilterValueCommit}
          />
        </If>

        <View class="w-[1px] h-4 bg-border mx-0.5" />

        {/* Group-By selector */}
        <View class="flex-row items-center gap-1.5">
          <ToneIcon name="layers" size={13} class="tint-ink-tertiary" />
          <Text class="text-xs text-ink-secondary">{copy().groupByTitle}</Text>
          <View class="w-[136px]">
            <StyledSelect
              items={groupBySelectItems()}
              value={props.groupBy?.field ?? "__none__"}
              accessibilityLabel={copy().groupByTitle}
              testID="tables-adv-groupby-select"
              onChange={(val) => {
                if (!val || val === "__none__") {
                  props.onGroupByChange(null);
                } else {
                  props.onGroupByChange({ field: val, collapsed_groups: [] });
                }
              }}
            />
          </View>
        </View>

        <View class="flex-row items-center gap-1 ml-auto">
          <ToneButton
            label={copy().addCondition}
            variant="secondary"
            size="sm"
            testID="tables-adv-add-filter-btn"
            onPress={handleAddCondition}
          />
          <ToneButton
            label={copy().addSubGroup}
            variant="ghost"
            size="sm"
            testID="tables-adv-add-subgroup-btn"
            onPress={handleAddSubGroup}
          />
          <ToneButton
            label={copy().addSort}
            variant="secondary"
            size="sm"
            testID="tables-adv-add-sort-btn"
            onPress={handleAddSort}
          />
          <If when={hasAnyActiveFilter()}>
            <ToneButton
              label={copy().saveViewConfig}
              variant="secondary"
              size="sm"
              testID="tables-adv-save-view-btn"
              onPress={props.onPersistToView}
            />
            <ToneButton
              label={copy().clearAll}
              variant="ghost"
              size="sm"
              testID="tables-adv-reset-btn"
              onPress={props.onResetAll}
            />
          </If>
        </View>
      </View>

      {/* Row 2: Recursive AND/OR Filter Group Builder */}
      <If when={Boolean(props.filterGroup && props.filterGroup.conditions.length > 0)}>
        <View
          class="flex-col gap-1.5 rounded-[10px] border border-border bg-background p-2.5"
          testID="tables-adv-filter-group"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <ToneIcon name="filter" size={12} class="tint-ink-secondary" />
              <Text class="text-xs font-medium text-ink-secondary">{copy().filtersTitle}</Text>
              <Button
                testID="tables-adv-filter-root-op"
                style={MOTION.press}
                class="px-2 py-0.5 rounded-[5px] bg-tint-strong hover:bg-tint-field active:scale-[0.96]"
                onPress={handleToggleRootOp}
              >
                <Text class="text-xs font-semibold text-foreground">
                  {props.filterGroup?.op === "or" ? copy().orLabel : copy().andLabel}
                </Text>
              </Button>
            </View>
          </View>

          <Each
            of={props.filterGroup?.conditions ?? []}
            key={(_entry, idx) => `fc-${idx}`}
          >
            {(entry, idx) => (
              <View class="flex-col gap-1">
                <If
                  when={isNestedFilterGroup(entry())}
                  else={
                    <View
                      class="flex-row flex-wrap items-center gap-1.5"
                      testID={`tables-adv-cond-${idx()}`}
                    >
                      <View class="w-[136px]">
                        <StyledSelect
                          items={fieldSelectItems()}
                          value={(entry() as TableFilterCondition).field}
                          accessibilityLabel={copy().filtersTitle}
                          onChange={(field) => {
                            if (field) updateConditionAt(idx(), { field });
                          }}
                        />
                      </View>
                      <View class="w-[128px]">
                        <StyledSelect
                          items={operatorItems()}
                          value={(entry() as TableFilterCondition).op}
                          accessibilityLabel="Operator"
                          onChange={(op) => {
                            if (op) updateConditionAt(idx(), { op: op as TableFilterOperator });
                          }}
                        />
                      </View>
                      <If
                        when={
                          (entry() as TableFilterCondition).op !== "is_empty" &&
                          (entry() as TableFilterCondition).op !== "is_not_empty"
                        }
                      >
                        <ToneInput
                          class="w-[164px]"
                          value={String((entry() as TableFilterCondition).value ?? "")}
                          placeholder={copy().valuePlaceholder}
                          testID={`tables-adv-cond-val-${idx()}`}
                          onChange={(v) => updateConditionAt(idx(), { value: v })}
                        />
                      </If>
                      <Button
                        testID={`tables-adv-cond-del-${idx()}`}
                        accessibilityLabel={t("common.delete")}
                        style={MOTION.press}
                        class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                        onPress={() => removeEntryAt(idx())}
                      >
                        <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  }
                >
                  {/* Nested AND/OR Sub-Group */}
                  <View
                    class="ml-3 pl-3 border-l-2 border-outline/60 flex-col gap-1.5 py-1"
                    testID={`tables-adv-subgroup-${idx()}`}
                  >
                    <View class="flex-row items-center gap-2">
                      <Text class="text-xs text-ink-tertiary">{copy().subGroupLabel}</Text>
                      <Button
                        testID={`tables-adv-subgroup-op-${idx()}`}
                        style={MOTION.press}
                        class="px-2 py-0.5 rounded-[5px] bg-tint-field hover:bg-tint-strong active:scale-[0.96]"
                        onPress={() =>
                          updateSubGroupAt(idx(), (sub) => ({
                            ...sub,
                            op: sub.op === "and" ? "or" : "and",
                          }))
                        }
                      >
                        <Text class="text-xs font-medium text-foreground">
                          {(entry() as TableFilterGroup).op === "or"
                            ? copy().orLabel
                            : copy().andLabel}
                        </Text>
                      </Button>
                      <Button
                        style={MOTION.press}
                        class="px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field"
                        onPress={() =>
                          updateSubGroupAt(idx(), (sub) => ({
                            ...sub,
                            conditions: [
                              ...sub.conditions,
                              createEmptyFilterCondition(props.fields),
                            ],
                          }))
                        }
                      >
                        <Text class="text-xs text-ink-secondary">{copy().addCondition}</Text>
                      </Button>
                      <Button
                        accessibilityLabel={t("common.delete")}
                        class="h-6 w-6 rounded-[5px] items-center justify-center hover:bg-tint-field ml-auto"
                        onPress={() => removeEntryAt(idx())}
                      >
                        <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                      </Button>
                    </View>

                    <Each
                      of={(entry() as TableFilterGroup).conditions}
                      key={(_subItem, subIdx) => `sub-${idx()}-${subIdx}`}
                    >
                      {(subItem, subIdx) => (
                        <If when={!isNestedFilterGroup(subItem())}>
                          <View class="flex-row flex-wrap items-center gap-1.5">
                            <View class="w-[128px]">
                              <StyledSelect
                                items={fieldSelectItems()}
                                value={(subItem() as TableFilterCondition).field}
                                accessibilityLabel={copy().subGroupLabel}
                                onChange={(field) => {
                                  if (!field) return;
                                  updateSubGroupAt(idx(), (sub) => ({
                                    ...sub,
                                    conditions: sub.conditions.map((c, ci) =>
                                      ci === subIdx() && !isNestedFilterGroup(c)
                                        ? { ...c, field }
                                        : c,
                                    ),
                                  }));
                                }}
                              />
                            </View>
                            <View class="w-[120px]">
                              <StyledSelect
                                items={operatorItems()}
                                value={(subItem() as TableFilterCondition).op}
                                accessibilityLabel="Sub operator"
                                onChange={(op) => {
                                  if (!op) return;
                                  updateSubGroupAt(idx(), (sub) => ({
                                    ...sub,
                                    conditions: sub.conditions.map((c, ci) =>
                                      ci === subIdx() && !isNestedFilterGroup(c)
                                        ? { ...c, op: op as TableFilterOperator }
                                        : c,
                                    ),
                                  }));
                                }}
                              />
                            </View>
                            <If
                              when={
                                (subItem() as TableFilterCondition).op !== "is_empty" &&
                                (subItem() as TableFilterCondition).op !== "is_not_empty"
                              }
                            >
                              <ToneInput
                                class="w-[148px]"
                                value={String((subItem() as TableFilterCondition).value ?? "")}
                                placeholder={copy().valuePlaceholder}
                                onChange={(v) =>
                                  updateSubGroupAt(idx(), (sub) => ({
                                    ...sub,
                                    conditions: sub.conditions.map((c, ci) =>
                                      ci === subIdx() && !isNestedFilterGroup(c)
                                        ? { ...c, value: v }
                                        : c,
                                    ),
                                  }))
                                }
                              />
                            </If>
                            <Button
                              accessibilityLabel={t("common.delete")}
                              class="h-6 w-6 rounded-[5px] items-center justify-center hover:bg-tint-field"
                              onPress={() =>
                                updateSubGroupAt(idx(), (sub) => ({
                                  ...sub,
                                  conditions: sub.conditions.filter((_, ci) => ci !== subIdx()),
                                }))
                              }
                            >
                              <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                            </Button>
                          </View>
                        </If>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Row 3: Multi-Level Sort Rules */}
      <If when={props.sorts.length > 0}>
        <View
          class="flex-row flex-wrap items-center gap-1.5"
          testID="tables-adv-sort-bar"
        >
          <ToneIcon name="arrow-up-down" size={12} class="tint-ink-secondary" />
          <Text class="text-xs font-medium text-ink-secondary">{copy().sortsTitle}</Text>
          <Each of={[...props.sorts]} key={(rule, i) => `sort-${i}-${rule.field}`}>
            {(rule, idx) => (
              <View
                testID={`tables-adv-sort-rule-${idx()}`}
                class="flex-row items-center gap-1 px-1.5 py-1 rounded-[8px] bg-background border border-border"
              >
                <View class="w-[120px]">
                  <StyledSelect
                    items={fieldSelectItems()}
                    value={rule().field}
                    accessibilityLabel={copy().sortsTitle}
                    onChange={(field) => {
                      if (field) handleUpdateSort(idx(), { field });
                    }}
                  />
                </View>
                <Button
                  testID={`tables-adv-sort-dir-${idx()}`}
                  style={MOTION.press}
                  class="h-6 px-2 rounded-[5px] bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
                  onPress={() =>
                    handleUpdateSort(idx(), { dir: rule().dir === "asc" ? "desc" : "asc" })
                  }
                >
                  <ToneIcon
                    name={rule().dir === "asc" ? "arrow-up" : "arrow-down"}
                    size={11}
                    class="tint-foreground"
                  />
                  <Text class="text-xs text-foreground">
                    {rule().dir === "asc" ? copy().asc : copy().desc}
                  </Text>
                </Button>
                <If when={props.sorts.length > 1}>
                  <Button
                    disabled={idx() === 0}
                    accessibilityLabel="Move sort up"
                    class="h-6 w-5 items-center justify-center rounded-[4px] hover:bg-tint-field disabled:opacity-30"
                    onPress={() => handleMoveSort(idx(), -1)}
                  >
                    <ToneIcon name="chevron-up" size={11} class="tint-ink-secondary" />
                  </Button>
                  <Button
                    disabled={idx() === props.sorts.length - 1}
                    accessibilityLabel="Move sort down"
                    class="h-6 w-5 items-center justify-center rounded-[4px] hover:bg-tint-field disabled:opacity-30"
                    onPress={() => handleMoveSort(idx(), 1)}
                  >
                    <ToneIcon name="chevron-down" size={11} class="tint-ink-secondary" />
                  </Button>
                </If>
                <Button
                  testID={`tables-adv-sort-del-${idx()}`}
                  accessibilityLabel={t("common.delete")}
                  class="h-6 w-6 items-center justify-center rounded-[5px] hover:bg-tint-field"
                  onPress={() => handleRemoveSort(idx())}
                >
                  <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                </Button>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
