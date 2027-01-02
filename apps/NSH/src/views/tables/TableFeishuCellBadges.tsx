/**
 * TableFeishuCellBadges.tsx — Compact Grid & Card cell renderers for all 18 Feishu Bitable
 * field types (currency, progress, rating, phone, barcode, location, attachment, stage,
 * group, bi_relation, lookup, 5 system columns, button, and ai_field).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneIcon, type ToneIconName } from "../../ui";
import {
  computeProgressPercent,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  formatCurrencyValue,
  formatLocationValue,
  formatSystemFieldDisplay,
  getTagToneSpec,
  parseAttachmentItems,
  parseGroupEntries,
  parseLookupValues,
  parseRatingValue,
  parseRelationEntries,
  type SpaceMemberOption,
} from "./tableContract";

export function isFeishuRichCellKind(kind: ExtendedFieldKind): boolean {
  switch (kind) {
    case "currency":
    case "progress":
    case "rating":
    case "phone":
    case "barcode":
    case "location":
    case "attachment":
    case "stage":
    case "group":
    case "bi_relation":
    case "lookup":
    case "created_time":
    case "updated_time":
    case "created_by":
    case "updated_by":
    case "auto_number":
    case "button":
    case "ai_field":
      return true;
    default:
      return false;
  }
}

export interface TableFeishuCellBadgeProps {
  kind: ExtendedFieldKind;
  field: TableField;
  record: TableRecord;
  meta?: ExtendedFieldMeta | null;
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  onQuickSaveCell?: (record: TableRecord, field: TableField, nextVal: TableCellValue) => void;
  onTriggerButton?: (record: TableRecord, field: TableField) => Promise<void> | void;
  onAiFillCell?: (record: TableRecord, field: TableField) => Promise<void> | void;
}

export function TableFeishuCellBadge(props: TableFeishuCellBadgeProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const actionBusy = signal<boolean>(false);
  const rawVal = () => props.record.cells[props.field.key];
  const colorMap = () => props.meta?.optionColors ?? props.field.option_colors;
  const targetTable = () => {
    const tid = props.meta?.relationTarget ?? props.field.relation_target;
    return tid ? (props.siblingTables?.find((tb) => tb.id === tid) ?? null) : null;
  };

  const runAsyncAction = async (fn?: () => Promise<void> | void) => {
    if (!fn || actionBusy()) return;
    actionBusy.set(true);
    try {
      await fn();
    } finally {
      actionBusy.set(false);
    }
  };

  const ratingIconName = (filled: boolean): ToneIconName => {
    const icon = props.meta?.rating?.icon ?? "star";
    if (icon === "heart") return "heart";
    if (icon === "flame") return "flame";
    return filled ? "star-filled" : "star";
  };

  const stageOptions = () => {
    const opts = props.meta?.options ?? props.field.options ?? [];
    if (opts.length > 0) return opts;
    const cur = typeof rawVal() === "string" ? String(rawVal()).trim() : "";
    return cur ? [cur] : [];
  };

  return (
    <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
      {/* Currency */}
      <If when={props.kind === "currency"}>
        <Text class="flex-1 text-base text-right font-medium tabular-nums text-foreground truncate">
          {formatCurrencyValue(rawVal(), props.meta)}
        </Text>
      </If>

      {/* Progress */}
      <If when={props.kind === "progress"}>
        {(() => {
          const prog = () => computeProgressPercent(rawVal(), props.meta);
          return (
            <View class="flex-1 flex-row items-center gap-2 min-w-0">
              <View class="flex-1 h-2 rounded-full bg-tint-strong overflow-hidden">
                <View
                  style={{ width: `${prog().percent}%` }}
                  class="h-full rounded-full bg-cobalt"
                />
              </View>
              <Text class="text-sm font-medium tabular-nums text-ink-secondary shrink-0">
                {prog().label || "0%"}
              </Text>
            </View>
          );
        })()}
      </If>

      {/* Rating (interactive clickable star / heart / flame icons) */}
      <If when={props.kind === "rating"}>
        {(() => {
          const parsed = () => parseRatingValue(rawVal(), props.meta);
          const indices = () => Array.from({ length: parsed().max }, (_, i) => i + 1);
          return (
            <View class="flex-row items-center gap-0.5 min-w-0">
              <Each of={indices()} key={(n) => `rat:${props.record.id}:${props.field.key}:${n}`}>
                {(n) => {
                  const filled = () => n() <= parsed().score;
                  return (
                    <Button
                      testID={`tables-rating-${props.record.id}-${props.field.key}-${n()}`}
                      accessibilityLabel={`${props.field.name} ${n()}`}
                      style={MOTION.press}
                      class="h-5 w-5 items-center justify-center rounded-[4px] hover:bg-tint-field active:scale-[0.9]"
                      onPress={() => {
                        const next = parsed().score === n() ? 0 : n();
                        props.onQuickSaveCell?.(props.record, props.field, next);
                      }}
                    >
                      <ToneIcon
                        name={ratingIconName(filled())}
                        size={12}
                        class={filled() ? "tint-warning" : "tint-ink-tertiary opacity-45"}
                      />
                    </Button>
                  );
                }}
              </Each>
            </View>
          );
        })()}
      </If>

      {/* Phone */}
      <If when={props.kind === "phone"}>
        <If when={Boolean(rawVal())}>
          <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border max-w-full">
            <ToneIcon name="message-square" size={11} class="tint-cobalt shrink-0" />
            <Text class="text-base font-mono text-cobalt truncate">{String(rawVal() ?? "")}</Text>
          </View>
        </If>
      </If>

      {/* Barcode */}
      <If when={props.kind === "barcode"}>
        <If when={Boolean(rawVal())}>
          <View class="flex-row items-center gap-1 min-w-0 max-w-full">
            <View class="px-1 py-0.5 rounded-[4px] bg-tint-strong shrink-0">
              <Text class="text-xs font-semibold text-ink-secondary">
                {(props.meta?.barcode?.format ?? "code128").toUpperCase()}
              </Text>
            </View>
            <Text class="text-base font-mono text-foreground truncate">{String(rawVal() ?? "")}</Text>
          </View>
        </If>
      </If>

      {/* Location */}
      <If when={props.kind === "location"}>
        <If when={Boolean(formatLocationValue(rawVal()))}>
          <View class="flex-row items-center gap-1 min-w-0 max-w-full">
            <ToneIcon name="map-pin" size={12} class="tint-cobalt shrink-0" />
            <Text class="text-base text-foreground truncate">{formatLocationValue(rawVal())}</Text>
          </View>
        </If>
      </If>

      {/* Attachment */}
      <If when={props.kind === "attachment"}>
        {(() => {
          const items = () => parseAttachmentItems(rawVal());
          return (
            <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
              <Each of={items().slice(0, 2)} key={(a, i) => `att:${props.record.id}:${i}:${a.url}`}>
                {(att) => (
                  <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border shrink-0 max-w-[116px]">
                    <ToneIcon name="paperclip" size={11} class="tint-ink-secondary shrink-0" />
                    <Text class="text-sm text-foreground truncate">{att().name}</Text>
                  </View>
                )}
              </Each>
              <If when={items().length > 2}>
                <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                  {`+${items().length - 2}`}
                </Text>
              </If>
            </View>
          );
        })()}
      </If>

      {/* Stage (ordered segmented progress pill stepper) */}
      <If when={props.kind === "stage"}>
        {(() => {
          const stages = () => stageOptions();
          const curVal = () => (typeof rawVal() === "string" ? String(rawVal()).trim() : "");
          const curIdx = () => stages().indexOf(curVal());
          return (
            <View class="flex-1 flex-row items-center gap-0.5 min-w-0 overflow-hidden">
              <Each of={stages().slice(0, 5)} key={(s, i) => `stg:${props.record.id}:${i}:${s}`}>
                {(stage, idx) => {
                  const active = () => idx() === curIdx();
                  const passed = () => curIdx() >= 0 && idx() < curIdx();
                  const tone = () => getTagToneSpec(stage(), colorMap());
                  return (
                    <Button
                      testID={`tables-stage-${props.record.id}-${props.field.key}-${idx()}`}
                      style={MOTION.press}
                      class={`px-1.5 py-0.5 rounded-[4px] shrink-0 active:scale-[0.95] ${
                        active()
                          ? tone().badgeClass
                          : passed()
                            ? "bg-cobalt/15 border border-cobalt/25"
                            : "bg-tint-group border border-border/50"
                      }`}
                      onPress={() => props.onQuickSaveCell?.(props.record, props.field, stage())}
                    >
                      <Text
                        class={`text-xs truncate max-w-[68px] ${
                          active()
                            ? `font-semibold ${tone().textClass}`
                            : passed()
                              ? "text-cobalt"
                              : "text-ink-tertiary"
                        }`}
                      >
                        {stage()}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          );
        })()}
      </If>

      {/* Group */}
      <If when={props.kind === "group"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each of={parseGroupEntries(rawVal()).slice(0, 2)} key={(g, i) => `grp:${i}:${g.id}`}>
            {(grp) => (
              <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border shrink-0">
                <ToneIcon name="users" size={11} class="tint-ink-secondary shrink-0" />
                <Text class="text-sm text-foreground truncate max-w-[100px]">
                  {grp().name || grp().id}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Bi-Relation */}
      <If when={props.kind === "bi_relation"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={parseRelationEntries(rawVal(), {
              targetTableId: props.meta?.relationTarget ?? props.field.relation_target,
              targetFields: targetTable()?.fields,
              relatedRecordsByTable: props.relatedRecordsByTable,
            }).slice(0, 2)}
            key={(l, i) => `birel:${props.record.id}:${i}:${l.raw}`}
          >
            {(link) => (
              <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] bg-cobalt/10 border border-cobalt/25 shrink-0">
                <ToneIcon name="arrow-up-down" size={11} class="tint-cobalt shrink-0" />
                <Text class="text-sm text-cobalt truncate max-w-[110px]">{link().label}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Lookup (read-only tag chips) */}
      <If when={props.kind === "lookup"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each of={parseLookupValues(rawVal()).slice(0, 3)} key={(v, i) => `lkp:${i}:${v}`}>
            {(val) => (
              <View class="px-1.5 py-0.5 rounded-[5px] bg-tint-group border border-border/80 shrink-0">
                <Text class="text-xs text-ink-secondary truncate max-w-[96px]">{val()}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* System Read-Only Metadata Columns (5 types) */}
      <If
        when={
          props.kind === "created_time" ||
          props.kind === "updated_time" ||
          props.kind === "created_by" ||
          props.kind === "updated_by" ||
          props.kind === "auto_number"
        }
      >
        <Text
          class={`text-xs truncate ${
            props.kind === "auto_number"
              ? "font-mono font-medium text-foreground bg-tint-group px-1.5 py-0.5 rounded-[4px]"
              : "text-ink-tertiary tabular-nums"
          }`}
        >
          {formatSystemFieldDisplay(
            props.kind,
            props.record,
            rawVal(),
            props.meta,
            props.spaceMembers,
          ) || "—"}
        </Text>
      </If>

      {/* Button Action Column */}
      <If when={props.kind === "button"}>
        <Button
          testID={`tables-action-btn-${props.record.id}-${props.field.key}`}
          disabled={actionBusy()}
          style={MOTION.press}
          class="min-h-7 px-2.5 py-0.5 rounded-[6px] bg-cobalt/12 border border-cobalt/35 hover:bg-cobalt/20 flex-row items-center gap-1 active:scale-[0.95] disabled:opacity-50"
          onPress={() => void runAsyncAction(() => props.onTriggerButton?.(props.record, props.field))}
        >
          <ToneIcon name="zap" size={12} class="tint-cobalt shrink-0" />
          <Text class="text-sm font-medium text-cobalt truncate">
            {actionBusy()
              ? zh() ? "执行中…" : "Running…"
              : props.meta?.button?.label || props.field.name}
          </Text>
        </Button>
      </If>

      {/* AI Auto-Fill Column */}
      <If when={props.kind === "ai_field"}>
        <View class="flex-1 flex-row items-center justify-between gap-1.5 min-w-0">
          <Text class="flex-1 text-base text-foreground truncate">
            {rawVal() ? String(rawVal()) : ""}
          </Text>
          <Button
            testID={`tables-aifill-btn-${props.record.id}-${props.field.key}`}
            disabled={actionBusy()}
            style={MOTION.press}
            class="min-h-6 px-2 py-0.5 rounded-[5px] bg-tint-field border border-border hover:bg-tint-strong flex-row items-center gap-1 shrink-0 active:scale-[0.95] disabled:opacity-50"
            onPress={() => void runAsyncAction(() => props.onAiFillCell?.(props.record, props.field))}
          >
            <ToneIcon name="sparkles" size={11} class="tint-cobalt shrink-0" />
            <Text class="text-sm font-medium text-ink-secondary">
              {actionBusy() ? "…" : zh() ? "AI 填充" : "AI Fill"}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
