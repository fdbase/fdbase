/**
 * TableGanttView.tsx — Feishu-parity Gantt timeline view:
 * - Day / Week / Month zoom switcher
 * - Horizontal timeline bars from `date_range` or `(date_field, end_date_field)`
 * - Milestone diamond marker for single-day items
 * - Click bar to open Row-as-Page or shift/adjust start & end dates inline
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { TableCellValue, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneButton, ToneIcon, ToneSegmented, type ToneSegmentedItem } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { getRecordTitle } from "../workspace/workspaceData";
import {
  type ExtendedFieldMeta,
  resolveExtendedFieldKind,
  serializeDateRangeValue,
} from "./tableContract";
import {
  computeGanttTimelineLayout,
  type GanttZoom,
  shiftIsoDateDays,
} from "./tableGanttHelpers";

export interface TableGanttViewProps {
  table: TableSchema;
  records: readonly TableRecord[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  startDateFieldKey: string | null;
  endDateFieldKey: string | null;
  hasMoreRecords: boolean;
  totalRecords: number;
  loadedRecordCount: number;
  loadingMore: boolean;
  onStartDateFieldChange: (key: string | null) => void;
  onEndDateFieldChange: (key: string | null) => void;
  onOpenRow: (rec: TableRecord) => void;
  onPatchRecordCells: (rec: TableRecord, cells: Record<string, TableCellValue>) => Promise<void> | void;
  onLoadMoreRecords: () => void;
}

export function TableGanttView(props: TableGanttViewProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const zoom = signal<GanttZoom>("week");

  const dateFields = computed(() =>
    props.table.fields.filter((f) => {
      const k = resolveExtendedFieldKind(f, props.fieldMetaByKey[f.key]);
      return k === "date" || k === "date_range" || k === "created_time" || k === "updated_time";
    }),
  );

  const effectiveStartKey = computed<string | null>(() => {
    const avail = dateFields();
    if (props.startDateFieldKey && avail.some((f) => f.key === props.startDateFieldKey)) {
      return props.startDateFieldKey;
    }
    const dr = avail.find((f) => resolveExtendedFieldKind(f, props.fieldMetaByKey[f.key]) === "date_range");
    return dr?.key ?? avail[0]?.key ?? null;
  });

  const startIsDateRange = computed<boolean>(() => {
    const k = effectiveStartKey();
    if (!k) return false;
    const f = props.table.fields.find((item) => item.key === k);
    return f ? resolveExtendedFieldKind(f, props.fieldMetaByKey[f.key]) === "date_range" : false;
  });

  const effectiveEndKey = computed<string | null>(() => {
    if (startIsDateRange()) return null;
    const avail = dateFields().filter((f) => f.key !== effectiveStartKey());
    if (props.endDateFieldKey && avail.some((f) => f.key === props.endDateFieldKey)) {
      return props.endDateFieldKey;
    }
    return avail[0]?.key ?? null;
  });

  const layout = computed(() =>
    computeGanttTimelineLayout(props.records, props.table.fields, {
      startFieldKey: effectiveStartKey(),
      endFieldKey: effectiveEndKey(),
      zoom: zoom(),
      fieldMetaByKey: props.fieldMetaByKey,
    }),
  );

  const zoomItems = (): readonly ToneSegmentedItem<GanttZoom>[] => [
    { value: "day", label: zh() ? "日" : "Day", testID: "gantt-zoom-day" },
    { value: "week", label: zh() ? "周" : "Week", testID: "gantt-zoom-week" },
    { value: "month", label: zh() ? "月" : "Month", testID: "gantt-zoom-month" },
  ];

  const handleShiftBar = (rec: TableRecord, startIso: string, endIso: string, deltaDays: number) => {
    const startKey = effectiveStartKey();
    if (!startKey) return;
    const nextStart = shiftIsoDateDays(startIso, deltaDays);
    const nextEnd = shiftIsoDateDays(endIso, deltaDays);
    if (startIsDateRange()) {
      void props.onPatchRecordCells(rec, {
        [startKey]: serializeDateRangeValue({ start: nextStart, end: nextEnd }),
      });
      return;
    }
    const endKey = effectiveEndKey();
    const patch: Record<string, TableCellValue> = { [startKey]: nextStart };
    if (endKey) patch[endKey] = nextEnd;
    void props.onPatchRecordCells(rec, patch);
  };

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="tables-gantt-view">
      {/* Gantt Toolbar */}
      <View class="h-11 px-5 border-b border-border bg-surface/60 flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneIcon name="sliders-horizontal" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm font-medium text-ink-secondary shrink-0">
            {zh() ? "开始/范围字段" : "Start / Range"}
          </Text>
          <View class="w-[150px]">
            <StyledSelect
              items={
                dateFields().length > 0
                  ? dateFields().map((f) => ({ value: f.key, title: f.name }))
                  : [{ value: "", title: zh() ? "无日期字段" : "No date field" }]
              }
              value={effectiveStartKey() ?? ""}
              accessibilityLabel="Gantt start date field"
              onChange={(v) => props.onStartDateFieldChange(v || null)}
            />
          </View>
          <If when={!startIsDateRange() && dateFields().length > 1}>
            <Text class="text-sm text-ink-tertiary shrink-0">{zh() ? "结束字段" : "End"}</Text>
            <View class="w-[140px]">
              <StyledSelect
                items={[
                  { value: "", title: zh() ? "单日/里程碑" : "Single day" },
                  ...dateFields()
                    .filter((f) => f.key !== effectiveStartKey())
                    .map((f) => ({ value: f.key, title: f.name })),
                ]}
                value={effectiveEndKey() ?? ""}
                accessibilityLabel="Gantt end date field"
                onChange={(v) => props.onEndDateFieldChange(v || null)}
              />
            </View>
          </If>
        </View>

        <ToneSegmented
          items={zoomItems()}
          value={zoom}
          accessibilityLabel={zh() ? "甘特图缩放" : "Gantt zoom"}
          onChange={(z) => zoom.set(z)}
        />
      </View>

      <If
        when={dateFields().length > 0}
        else={
          <View class="flex-1 items-center justify-center p-8 gap-2" testID="tables-gantt-empty-fields">
            <ToneIcon name="calendar" size={22} class="tint-ink-tertiary" />
            <Text class="text-base text-ink-secondary">
              {zh()
                ? "请先在表格中添加「日期」或「日期范围」字段以使用甘特图"
                : "Add a Date or Date Range field to use Gantt view"}
            </Text>
          </View>
        }
      >
        <Scroll class="flex-1" contentClass="flex-col">
          {/* Header Row */}
          <View class="flex-row border-b border-border bg-surface h-9 shrink-0">
            <View class="w-[220px] px-3 justify-center border-r border-border shrink-0">
              <Text class="text-sm font-semibold text-ink-secondary">
                {zh() ? `任务列表 (${props.records.length})` : `Records (${props.records.length})`}
              </Text>
            </View>
            <Scroll horizontal={true} class="flex-1">
              <View
                style={{ width: layout().totalWidthPx }}
                class="relative h-full flex-row items-center"
              >
                <Each of={layout().ticks} key={(tk) => tk.key}>
                  {(tk) => (
                    <View
                      style={{ left: tk().leftPx, width: tk().widthPx }}
                      class={`absolute top-0 bottom-0 px-1.5 justify-center border-r border-border/60 ${
                        tk().isToday ? "bg-cobalt/12" : ""
                      }`}
                    >
                      <Text
                        class={`text-xs tabular-nums truncate ${
                          tk().isToday ? "font-semibold text-cobalt" : "text-ink-tertiary"
                        }`}
                      >
                        {tk().label}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </View>

          {/* Task Rows */}
          <Each of={layout().bars} key={(b) => `gantt-row-${b.record.id}`}>
            {(bar) => {
              const title = () => getRecordTitle(bar().record, props.table.fields);
              return (
                <View
                  testID={`gantt-row-${bar().record.id}`}
                  class="flex-row h-11 border-b border-border/60 hover:bg-tint-group items-center"
                >
                  {/* Left Record Title + Quick Shift Controls */}
                  <View class="w-[220px] h-full px-3 border-r border-border flex-row items-center justify-between gap-1 shrink-0">
                    <Button
                      class="flex-1 min-w-0 py-1 hover:opacity-80"
                      onPress={() => props.onOpenRow(bar().record)}
                    >
                      <Text class="text-base font-medium text-foreground truncate">{title()}</Text>
                    </Button>
                    <If when={Boolean(bar().span)}>
                      <View class="flex-row items-center gap-0.5 shrink-0">
                        <Button
                          testID={`gantt-shift-left-${bar().record.id}`}
                          accessibilityLabel={zh() ? "提前 1 天" : "Shift -1d"}
                          class="h-5 w-5 rounded-[4px] items-center justify-center hover:bg-tint-field"
                          onPress={() => {
                            const sp = bar().span;
                            if (sp) handleShiftBar(bar().record, sp.startIso, sp.endIso, -1);
                          }}
                        >
                          <ToneIcon name="chevron-left" size={11} class="tint-ink-tertiary" />
                        </Button>
                        <Button
                          testID={`gantt-shift-right-${bar().record.id}`}
                          accessibilityLabel={zh() ? "推迟 1 天" : "Shift +1d"}
                          class="h-5 w-5 rounded-[4px] items-center justify-center hover:bg-tint-field"
                          onPress={() => {
                            const sp = bar().span;
                            if (sp) handleShiftBar(bar().record, sp.startIso, sp.endIso, 1);
                          }}
                        >
                          <ToneIcon name="chevron-right" size={11} class="tint-ink-tertiary" />
                        </Button>
                      </View>
                    </If>
                  </View>

                  {/* Right Timeline Track */}
                  <Scroll horizontal={true} class="flex-1 h-full">
                    <View style={{ width: layout().totalWidthPx }} class="relative h-full justify-center">
                      <If when={layout().todayOffsetPx !== null}>
                        <View
                          style={{ left: layout().todayOffsetPx ?? 0 }}
                          class="absolute top-0 bottom-0 w-[1px] bg-cobalt/50"
                        />
                      </If>

                      <If
                        when={Boolean(bar().span)}
                        else={
                          <View class="px-3">
                            <Text class="text-sm text-ink-tertiary">
                              {zh() ? "未排期" : "Unscheduled"}
                            </Text>
                          </View>
                        }
                      >
                        <If
                          when={bar().isMilestone}
                          else={
                            <Button
                              testID={`gantt-bar-${bar().record.id}`}
                              style={{ ...MOTION.press, left: bar().leftPx, width: bar().widthPx }}
                              class="absolute min-h-7 px-2 py-0.5 rounded-[6px] bg-cobalt/18 border border-cobalt/45 hover:bg-cobalt/28 flex-row items-center overflow-hidden active:scale-[0.98]"
                              onPress={() => props.onOpenRow(bar().record)}
                            >
                              <Text class="text-sm font-medium text-cobalt truncate">
                                {`${title()} (${bar().span?.startIso ?? ""} ~ ${bar().span?.endIso ?? ""})`}
                              </Text>
                            </Button>
                          }
                        >
                          <Button
                            testID={`gantt-milestone-${bar().record.id}`}
                            style={{ ...MOTION.press, left: bar().leftPx }}
                            class="absolute flex-row items-center gap-1.5 px-2 min-h-7 py-0.5 rounded-[6px] bg-warning/18 border border-warning/45 hover:bg-warning/28"
                            onPress={() => props.onOpenRow(bar().record)}
                          >
                            <ToneIcon name="star-filled" size={11} class="tint-warning shrink-0" />
                            <Text class="text-sm font-medium text-warning truncate">
                              {`${title()} · ${bar().span?.startIso ?? ""}`}
                            </Text>
                          </Button>
                        </If>
                      </If>
                    </View>
                  </Scroll>
                </View>
              );
            }}
          </Each>

          <If when={props.hasMoreRecords}>
            <View class="items-center py-3">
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
            </View>
          </If>
        </Scroll>
      </If>
    </View>
  );
}
