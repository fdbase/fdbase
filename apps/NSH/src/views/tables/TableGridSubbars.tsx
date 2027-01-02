/**
 * TableGridSubbars.tsx — Opt-in inline edit bar & per-column aggregation chip selector
 * extracted from `TableGridView.tsx` so both stay focused and <= 600 lines.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { resolvedBcp47, resolvedLocale, t } from "../../lib/i18n";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneButton, ToneIcon, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  type ColumnAggregationSummary,
  parseRelationLinks,
  type RelationLinkItem,
} from "../workspace/workspaceData";

export type ColumnAggMode = "default" | "sum" | "avg" | "min" | "max" | "count" | "empty" | "filled";

function formatAggNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 100) / 100;
  return rounded.toLocaleString(resolvedBcp47());
}

function aggModeLabel(mode: ColumnAggMode): string {
  const zh = resolvedLocale() === "zh-CN";
  switch (mode) {
    case "default": return zh ? "默认摘要" : "Default";
    case "sum": return zh ? "合计" : "Sum";
    case "avg": return zh ? "均值" : "Avg";
    case "min": return zh ? "最小值" : "Min";
    case "max": return zh ? "最大值" : "Max";
    case "count": return zh ? "计数" : "Count";
    case "filled": return zh ? "非空数" : "Filled";
    case "empty": return zh ? "空值数" : "Empty";
  }
}

export function computeCustomColumnAggLabel(
  field: TableField,
  records: readonly TableRecord[],
  mode: ColumnAggMode,
  defaultSummary?: ColumnAggregationSummary,
): string {
  const zh = resolvedLocale() === "zh-CN";
  if (mode === "default" && defaultSummary) {
    if (defaultSummary.kind === "number") {
      return t("tables.agg.sumAvg", {
        name: defaultSummary.fieldName,
        sum: formatAggNumber(defaultSummary.sum),
        avg: formatAggNumber(defaultSummary.avg),
      });
    }
    return t("tables.agg.checked", {
      name: defaultSummary.fieldName,
      checked: defaultSummary.checked,
      total: defaultSummary.total,
    });
  }

  const nums: number[] = [];
  let filled = 0;
  for (const r of records) {
    const val = r.cells[field.key];
    const isEmpty =
      val === null || val === undefined || val === "" || (Array.isArray(val) && val.length === 0);
    if (!isEmpty) filled += 1;
    if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
    else if (typeof val === "string" && val.trim() !== "") {
      const n = Number(val);
      if (Number.isFinite(n)) nums.push(n);
    }
  }

  if (mode === "count") return `${field.name} ${zh ? "计数" : "Count"} ${records.length}`;
  if (mode === "filled") return `${field.name} ${zh ? "非空" : "Filled"} ${filled}/${records.length}`;
  if (mode === "empty") return `${field.name} ${zh ? "空值" : "Empty"} ${records.length - filled}`;
  if (nums.length === 0) return `${field.name} —`;
  if (mode === "sum") return `${field.name} ${zh ? "合计" : "Sum"} ${formatAggNumber(nums.reduce((a, b) => a + b, 0))}`;
  if (mode === "avg") return `${field.name} ${zh ? "均值" : "Avg"} ${formatAggNumber(nums.reduce((a, b) => a + b, 0) / nums.length)}`;
  if (mode === "min") return `${field.name} ${zh ? "最小" : "Min"} ${formatAggNumber(Math.min(...nums))}`;
  if (mode === "max") return `${field.name} ${zh ? "最大" : "Max"} ${formatAggNumber(Math.max(...nums))}`;
  return `${field.name} ${filled}`;
}

export function ColumnAggChip(props: {
  field: TableField;
  records: readonly TableRecord[];
  defaultSummary?: ColumnAggregationSummary;
  mode: ColumnAggMode;
  onModeChange: (next: ColumnAggMode) => void;
}): JSX.Element {
  const open = signal<boolean>(false);
  const label = () =>
    computeCustomColumnAggLabel(props.field, props.records, props.mode, props.defaultSummary);
  const modes: readonly ColumnAggMode[] =
    props.field.type === "number"
      ? ["default", "sum", "avg", "min", "max", "filled", "empty"]
      : ["default", "count", "filled", "empty"];

  return (
    <Popover
      open={open()}
      placement="top"
      align="start"
      offset={4}
      closeOnEscape={true}
      closeOnPressOutside={true}
      popupStyle={MOTION.popover}
      popupClass="w-[152px] rounded-[10px] bg-panel border border-outline shadow-tone-m p-1 gap-0.5"
      onOpenChange={({ open: next }) => open.set(next)}
      onCancel={() => open.set(false)}
      trigger={
        <Button
          testID={`tables-agg-col-${props.field.key}`}
          style={MOTION.press}
          class="px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field active:scale-[0.97]"
        >
          <Text class="text-sm text-ink-secondary tabular-nums truncate">{label()}</Text>
        </Button>
      }
    >
      <View class="gap-0.5">
        <Each of={[...modes]} key={(m) => `agg-m-${props.field.key}-${m}`}>
          {(m) => (
            <Button
              testID={`tables-agg-mode-${props.field.key}-${m()}`}
              class="w-full flex-row items-center justify-between px-2 py-1.5 rounded-[6px] hover:bg-tint-field"
              onPress={() => {
                props.onModeChange(m());
                open.set(false);
              }}
            >
              <Text class="text-base text-foreground">{aggModeLabel(m())}</Text>
              <If when={props.mode === m()}>
                <ToneIcon name="check" size={11} class="tint-foreground" />
              </If>
            </Button>
          )}
        </Each>
      </View>
    </Popover>
  );
}

export interface TableInlineEditBarProps {
  table: TableSchema;
  record: TableRecord;
  activeField: TableField;
  editValue: string;
  boolValue: boolean;
  saving: boolean;
  onClose: () => void;
  onSelectField: (rec: TableRecord, field: TableField) => void;
  onEditValueChange: (v: string) => void;
  onQuickSave: () => void;
  onSaveCellValue: (field: TableField, nextVal: TableCellValue) => void;
  onOpenRowPage: (rec: TableRecord) => void;
  onOpenRelation: (link: RelationLinkItem) => void;
}

export function TableInlineEditBar(props: TableInlineEditBarProps): JSX.Element {
  return (
    <View
      class="flex-col gap-1.5 px-5 py-2 border-b border-border bg-surface"
      testID="tables-inline-edit-bar"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View
          class="flex-row items-center gap-1 flex-wrap flex-1"
          accessibilityLabel={t("tables.inlineFieldA11y")}
        >
          <Each of={[...props.table.fields]} key={(f) => f.key}>
            {(field) => {
              const isPicked = () => props.activeField.key === field().key;
              return (
                <Button
                  testID={`tables-inline-field-${field().key}`}
                  selected={isPicked()}
                  style={MOTION.press}
                  class={`px-2 py-1 rounded-[6px] active:scale-[0.97] ${
                    isPicked() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                  onPress={() => props.onSelectField(props.record, field())}
                >
                  <Text
                    class={`text-sm ${
                      isPicked() ? "font-medium text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {field().name}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
        <Button
          accessibilityLabel={t("common.close")}
          class="h-6 w-6 rounded-[5px] items-center justify-center hover:bg-tint-field shrink-0"
          onPress={props.onClose}
        >
          <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
        </Button>
      </View>

      <View class="flex-row items-center gap-2">
        <If when={props.activeField.type === "boolean"}>
          <ToneButton
            label={props.boolValue ? t("common.yes") : t("common.no")}
            variant="secondary"
            size="sm"
            selected={props.boolValue}
            busy={props.saving}
            testID="tables-inline-bool-toggle"
            onPress={() => props.onSaveCellValue(props.activeField, !props.boolValue)}
          />
        </If>

        <If when={props.activeField.type === "select" && (props.activeField.options?.length ?? 0) > 0}>
          <View class="w-[220px]">
            <StyledSelect
              items={[
                { value: "__empty__", title: t("common.noneSelected") },
                ...(props.activeField.options ?? []).map((opt) => ({ value: opt, title: opt })),
              ]}
              value={props.editValue || "__empty__"}
              accessibilityLabel={props.activeField.name}
              testID="tables-inline-select"
              onChange={(value) => {
                const next = !value || value === "__empty__" ? null : value;
                props.onEditValueChange(next ?? "");
                props.onSaveCellValue(props.activeField, next);
              }}
            />
          </View>
        </If>

        <If
          when={
            props.activeField.type !== "boolean" &&
            !(props.activeField.type === "select" && (props.activeField.options?.length ?? 0) > 0)
          }
        >
          <ToneInput
            class="flex-1 max-w-[360px]"
            value={props.editValue}
            placeholder={
              props.activeField.type === "relation"
                ? t("tables.inlineRelationPlaceholder")
                : props.activeField.type === "date"
                  ? "YYYY-MM-DD"
                  : t("tables.quickEditPlaceholder")
            }
            testID="tables-inline-edit-input"
            onChange={props.onEditValueChange}
            onSubmit={props.onQuickSave}
          />
          <ToneButton
            label={t("tables.update")}
            variant="secondary"
            size="sm"
            busy={props.saving}
            testID="tables-inline-save-btn"
            onPress={props.onQuickSave}
          />
        </If>

        <If
          when={
            props.activeField.type === "relation" &&
            parseRelationLinks(props.editValue).length > 0
          }
        >
          <View class="flex-row items-center gap-1">
            <Each
              of={parseRelationLinks(props.editValue)}
              key={(l, idx) => `inline-rel:${idx}:${l.raw}`}
            >
              {(link, idx) => (
                <Button
                  testID={`tables-inline-relation-chip-${idx()}`}
                  accessibilityLabel={t("tables.relationOpenA11y", { label: link().label })}
                  style={MOTION.press}
                  class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] bg-tint-field border border-border hover:bg-tint-strong active:scale-[0.97]"
                  onPress={() => props.onOpenRelation(link())}
                >
                  <Text class="text-sm text-foreground">{link().label}</Text>
                  <ToneIcon name="chevron-right" size={11} class="tint-ink-tertiary" />
                </Button>
              )}
            </Each>
          </View>
        </If>

        <ToneButton
          label={t("tables.rowAsPage")}
          variant="ghost"
          size="sm"
          testID="tables-inline-open-sheet-btn"
          onPress={() => props.onOpenRowPage(props.record)}
        />
      </View>
    </View>
  );
}
