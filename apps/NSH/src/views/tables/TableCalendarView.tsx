/**
 * TableCalendarView.tsx — Real Interactive Month Grid Calendar for `core.tables`.
 *
 * Features:
 * - True 7-column Mon–Sun month grid with month navigation (`<`, `Today`, `>`) & Today highlight
 * - Supports both `date` and `date_range` fields (including multi-day spans within the month)
 * - Selectable date field picker when a table has multiple date/date_range fields
 * - Smart initial month selection: shows today's month if it has records, otherwise focuses the
 *   month of the first dated record so schedules are immediately visible
 * - Preserves `tables-calendar-row-${rec.id}` testIDs on every record button
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { pushToast, triggerDataRefresh } from "../../lib/store";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { getRecordTitle } from "../workspace/workspaceData";
import { parseDateRangeValue, resolveExtendedFieldKind } from "./tableContract";

export interface CalendarMonthDay {
  iso: string;
  day: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  records: TableRecord[];
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatIsoDate(year: number, monthIndex: number, day: number): string {
  return `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;
}

function extractRecordDateBounds(
  rec: TableRecord,
  dateField: TableField | null,
): { start: string; end: string } | null {
  if (dateField) {
    const raw = rec.cells[dateField.key];
    if (raw === null || raw === undefined || raw === "") return null;
    const range = parseDateRangeValue(raw);
    const start = range.start.slice(0, 10);
    const end = range.end ? range.end.slice(0, 10) : start;
    if (/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return { start, end: /^\d{4}-\d{2}-\d{2}$/.test(end) && end >= start ? end : start };
    }
    return null;
  }
  if (rec.updated_at && rec.updated_at.length >= 10) {
    const d = rec.updated_at.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return { start: d, end: d };
  }
  return null;
}

/** Builds a 6-row (or 5-row) Monday-first calendar grid for `(year, monthIndex)`. */
export function buildCalendarMonthGrid(
  year: number,
  monthIndex: number,
  records: readonly TableRecord[],
  dateField: TableField | null,
  todayIso: string,
): { weeks: CalendarMonthDay[][]; undated: TableRecord[] } {
  const byDay = new Map<string, TableRecord[]>();
  const undated: TableRecord[] = [];

  const monthStartIso = formatIsoDate(year, monthIndex, 1);
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const monthEndIso = formatIsoDate(year, monthIndex, daysInMonth);

  for (const rec of records) {
    const bounds = extractRecordDateBounds(rec, dateField);
    if (!bounds) {
      undated.push(rec);
      continue;
    }
    if (bounds.end < monthStartIso || bounds.start > monthEndIso) {
      continue;
    }
    // Expand up to 31 days within the visible month for date_range spans
    const clampedStart = bounds.start < monthStartIso ? monthStartIso : bounds.start;
    const clampedEnd = bounds.end > monthEndIso ? monthEndIso : bounds.end;
    const startDay = Number(clampedStart.slice(8, 10));
    const endDay = Number(clampedEnd.slice(8, 10));
    for (let d = startDay; d <= endDay; d += 1) {
      const iso = formatIsoDate(year, monthIndex, d);
      const list = byDay.get(iso) ?? [];
      list.push(rec);
      byDay.set(iso, list);
    }
  }

  const firstWeekday = (new Date(Date.UTC(year, monthIndex, 1)).getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const totalCells = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;
  const cells: CalendarMonthDay[] = [];

  for (let i = 0; i < totalCells; i += 1) {
    const dateObj = new Date(Date.UTC(year, monthIndex, 1 - firstWeekday + i));
    const y = dateObj.getUTCFullYear();
    const m = dateObj.getUTCMonth();
    const d = dateObj.getUTCDate();
    const iso = formatIsoDate(y, m, d);
    cells.push({
      iso,
      day: d,
      inCurrentMonth: y === year && m === monthIndex,
      isToday: iso === todayIso,
      records: byDay.get(iso) ?? [],
    });
  }

  const weeks: CalendarMonthDay[][] = [];
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7));
  }
  return { weeks, undated };
}

export interface TableCalendarViewProps {
  table: TableSchema;
  records: readonly TableRecord[];
  dateFieldKey: string | null;
  hasMoreRecords: boolean;
  totalRecords: number;
  loadedRecordCount: number;
  loadingMore: boolean;
  onDateFieldChange: (fieldKey: string | null) => void;
  onOpenRow: (rec: TableRecord) => void;
  onQuickAddForDate?: (isoDate: string, cells: Record<string, TableCellValue>) => Promise<boolean>;
  onLoadMoreRecords: () => void;
}

export function TableCalendarView(props: TableCalendarViewProps): JSX.Element {
  const now = new Date();
  const todayIso = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;

  const manualMonthByTable = signal<Record<string, { year: number; month: number }>>({});
  const projecting = signal(false);

  const zh = () => resolvedLocale() === "zh-CN";

  const dateFields = computed(() =>
    props.table.fields.filter((f) => {
      const k = resolveExtendedFieldKind(f);
      return k === "date" || k === "date_range";
    }),
  );

  const activeDateField = computed<TableField | null>(() => {
    const list = dateFields();
    if (props.dateFieldKey) {
      const hit = list.find((f) => f.key === props.dateFieldKey);
      if (hit) return hit;
    }
    return list[0] ?? null;
  });

  const dateFieldItems = computed<SelectItem[]>(() =>
    dateFields().map((f) => ({ value: f.key, title: f.name })),
  );

  // Pure computed initial month (zero signal writes inside effects): stays on today's month
  // if it has any record, otherwise focuses the first dated record's month.
  const activeYearMonth = computed<{ year: number; month: number }>(() => {
    const manual = manualMonthByTable()[props.table.id];
    if (manual) return manual;
    const recs = props.records;
    const df = activeDateField();
    const currentMonthPrefix = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
    let firstDated: string | null = null;
    for (const r of recs) {
      const b = extractRecordDateBounds(r, df);
      if (!b) continue;
      if (!firstDated) firstDated = b.start;
      if (b.start.startsWith(currentMonthPrefix) || b.end.startsWith(currentMonthPrefix)) {
        return { year: now.getFullYear(), month: now.getMonth() };
      }
    }
    if (firstDated) {
      const y = Number(firstDated.slice(0, 4));
      const m = Number(firstDated.slice(5, 7)) - 1;
      if (Number.isFinite(y) && Number.isFinite(m) && m >= 0 && m <= 11) {
        return { year: y, month: m };
      }
    }
    return { year: now.getFullYear(), month: now.getMonth() };
  });

  const viewYear = () => activeYearMonth().year;
  const viewMonth = () => activeYearMonth().month;

  const grid = computed(() =>
    buildCalendarMonthGrid(viewYear(), viewMonth(), props.records, activeDateField(), todayIso),
  );

  const shiftMonth = (delta: number) => {
    const d = new Date(Date.UTC(viewYear(), viewMonth() + delta, 1));
    manualMonthByTable.update((prev) => ({
      ...prev,
      [props.table.id]: { year: d.getUTCFullYear(), month: d.getUTCMonth() },
    }));
  };

  const jumpToday = () => {
    manualMonthByTable.update((prev) => ({
      ...prev,
      [props.table.id]: { year: now.getFullYear(), month: now.getMonth() },
    }));
  };

  const monthHeading = computed(() => {
    const y = viewYear();
    const m = viewMonth() + 1;
    if (zh()) return `${y} 年 ${m} 月`;
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${names[viewMonth()] ?? m} ${y}`;
  });

  const weekdayLabels = computed(() =>
    zh()
      ? ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
      : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  );

  const handleQuickAddDay = (isoDate: string) => {
    if (!props.onQuickAddForDate) return;
    const primaryField =
      props.table.fields.find((f) => f.type === "text") ?? props.table.fields[0];
    const df = activeDateField();
    const cells: Record<string, TableCellValue> = {};
    if (primaryField) {
      cells[primaryField.key] = zh() ? `新日程 (${isoDate})` : `Event (${isoDate})`;
    }
    if (df) {
      const k = resolveExtendedFieldKind(df);
      cells[df.key] = k === "date_range" ? { start: isoDate } : isoDate;
    }
    void props.onQuickAddForDate(isoDate, cells);
  };

  const handleProjectToCalendar = async () => {
    const df = activeDateField();
    if (!df) {
      pushToast({ title: t("calendar.table.projectNoDateField"), severity: "warning" });
      return;
    }
    const titleField =
      props.table.fields.find((f) => f.type === "text") ?? props.table.fields[0];
    projecting.set(true);
    try {
      const res = await apiClient.projectTableToCalendar(props.table.id, {
        space_id: props.table.space_id,
        date_field_key: df.key,
        title_field_key: titleField?.key,
        enabled: true,
      });
      triggerDataRefresh();
      pushToast({
        title: t("calendar.table.projectedToast", { count: res.projected_count }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("calendar.table.projectFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      projecting.set(false);
    }
  };

  return (
    <View class="flex-1 flex-col overflow-hidden" testID="tables-calendar-view">
      {/* Month Navigation Toolbar */}
      <View class="px-5 py-2.5 border-b border-border/60 flex-row items-center justify-between gap-2 bg-surface/50 shrink-0">
        <View class="flex-row items-center gap-2">
          <Button
            testID="tables-calendar-prev-month"
            accessibilityLabel={zh() ? "上个月" : "Previous month"}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] border border-border items-center justify-center hover:bg-tint-field active:scale-[0.95]"
            onPress={() => shiftMonth(-1)}
          >
            <ToneIcon name="chevron-left" size={13} class="tint-ink-secondary" />
          </Button>
          <Text
            testID="tables-calendar-month-label"
            class="text-lg font-medium text-foreground tabular-nums min-w-[112px] text-center"
          >
            {monthHeading()}
          </Text>
          <Button
            testID="tables-calendar-next-month"
            accessibilityLabel={zh() ? "下个月" : "Next month"}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] border border-border items-center justify-center hover:bg-tint-field active:scale-[0.95]"
            onPress={() => shiftMonth(1)}
          >
            <ToneIcon name="chevron-right" size={13} class="tint-ink-secondary" />
          </Button>
          <ToneButton
            label={zh() ? "今天" : "Today"}
            variant="secondary"
            size="sm"
            testID="tables-calendar-today-btn"
            onPress={jumpToday}
          />
        </View>

        <View class="flex-row items-center gap-2">
          <If when={dateFieldItems().length > 0}>
            <View class="flex-row items-center gap-1.5">
              <ToneIcon name="calendar" size={13} class="tint-ink-tertiary" />
              <View class="w-[144px]">
                <StyledSelect
                  items={dateFieldItems()}
                  value={activeDateField()?.key ?? ""}
                  accessibilityLabel={zh() ? "日期字段" : "Date field"}
                  testID="tables-calendar-datefield-select"
                  onChange={(val) => props.onDateFieldChange(val || null)}
                />
              </View>
            </View>
          </If>
          <ToneButton
            testID="tables-calendar-project-btn"
            variant="secondary"
            size="sm"
            busy={projecting()}
            disabled={!activeDateField()}
            label={t("calendar.table.projectCta")}
            onPress={() => void handleProjectToCalendar()}
          >
            <ToneIcon name="calendar" size={13} class="tint-ink-secondary" />
          </ToneButton>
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
      </View>

      {/* Weekday Header Row */}
      <View class="flex-row border-b border-border bg-surface px-5 py-1.5 shrink-0">
        <Each of={weekdayLabels()} key={(w) => `wk-${w}`}>
          {(dayName) => (
            <View class="flex-1 px-1">
              <Text class="text-sm text-ink-secondary text-center">{dayName()}</Text>
            </View>
          )}
        </Each>
      </View>

      {/* Month Grid + Undated Section */}
      <Scroll class="flex-1" contentClass="p-5 gap-4">
        <View class="rounded-[12px] border border-border overflow-hidden bg-background" testID="tables-calendar-month-grid">
          <Each of={grid().weeks} key={(_wk, wi) => `cal-wk-${viewYear()}-${viewMonth()}-${wi}`}>
            {(week) => (
              <View class="flex-row border-b border-border/70">
                <Each of={week()} key={(cell) => cell.iso}>
                  {(cell) => (
                    <View
                      testID={`tables-calendar-day-${cell().iso}`}
                      class={`flex-1 min-h-[104px] p-1.5 border-r border-border/60 gap-1 ${
                        cell().inCurrentMonth ? "bg-background" : "bg-surface/40"
                      }`}
                    >
                      <View class="flex-row items-center justify-between px-0.5">
                        <View
                          class={`h-5 min-w-[20px] px-1 rounded-full items-center justify-center ${
                            cell().isToday ? "bg-foreground" : ""
                          }`}
                        >
                          <Text
                            class={`text-xs tabular-nums ${
                              cell().isToday
                                ? "text-background"
                                : cell().inCurrentMonth
                                  ? "text-foreground"
                                  : "text-ink-tertiary"
                            }`}
                          >
                            {`${cell().day}`}
                          </Text>
                        </View>
                        <If when={Boolean(props.onQuickAddForDate) && cell().inCurrentMonth}>
                          <Button
                            testID={`tables-calendar-add-${cell().iso}`}
                            accessibilityLabel={`${t("tables.newRecord")} ${cell().iso}`}
                            class="h-5 w-5 rounded-[4px] items-center justify-center hover:bg-tint-field opacity-60 hover:opacity-100"
                            onPress={() => handleQuickAddDay(cell().iso)}
                          >
                            <ToneIcon name="plus" size={11} class="tint-ink-tertiary" />
                          </Button>
                        </If>
                      </View>

                      <View class="gap-1">
                        <Each of={cell().records} key={(r) => `${cell().iso}:${r.id}`}>
                          {(rec) => (
                            <Button
                              testID={`tables-calendar-row-${rec().id}`}
                              accessibilityLabel={t("tables.openRecordA11y", {
                                title: getRecordTitle(rec(), props.table.fields),
                              })}
                              style={MOTION.press}
                              class="w-full px-2 py-1 rounded-[6px] bg-surface border border-border/70 hover:bg-tint-field active:scale-[0.98]"
                              onPress={() => props.onOpenRow(rec())}
                            >
                              <Text class="text-sm text-foreground truncate">
                                {getRecordTitle(rec(), props.table.fields)}
                              </Text>
                            </Button>
                          )}
                        </Each>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>

        {/* Undated records bucket */}
        <If when={grid().undated.length > 0}>
          <View class="gap-2" testID="tables-calendar-undated">
            <View class="flex-row items-center gap-2">
              <Text class="text-base text-ink-secondary">{t("tables.undated")}</Text>
              <ToneBadge label={`${grid().undated.length}`} tone="neutral" />
            </View>
            <View class="gap-1">
              <Each of={grid().undated} key={(r) => `undated:${r.id}`}>
                {(rec) => (
                  <Button
                    testID={`tables-calendar-row-${rec().id}`}
                    accessibilityLabel={t("tables.openRecordA11y", {
                      title: getRecordTitle(rec(), props.table.fields),
                    })}
                    style={MOTION.press}
                    class="rounded-[10px] bg-surface px-3.5 py-2 flex-row items-center justify-between gap-3 hover:bg-tint-field active:scale-[0.98]"
                    onPress={() => props.onOpenRow(rec())}
                  >
                    <Text class="text-base text-foreground flex-1 truncate">
                      {getRecordTitle(rec(), props.table.fields)}
                    </Text>
                    <ToneIcon name="chevron-right" size={14} />
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
