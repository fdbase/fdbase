import {
  AlertTriangle,
  Calendar as CalendarIcon,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  Inbox,
  List,
  Plus,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { TonePopover } from "@/components/ui/popover";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  addMonths,
  buildMonthGrid,
  formatDateValueForField,
  formatDayAgendaHeading,
  formatMonthHeading,
  formatTimeZoneBadge,
  formatWeekdayHeaders,
  getLocalTimeZone,
  getTodayDateKey,
  makeDateKey,
  packWeekSpanningBars,
  parseDateKey,
  type DateKey,
  type WeekStartDay,
} from "@/lib/calendar-grid";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { getRecordFieldValue, type CalendarViewConfig } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableRecord } from "@/types";

import {
  buildMonthlyAgendaGroups,
  isDateFieldWritable,
  isDateTimeTableField,
  projectRecordsToCalendar,
  resolveCalendarFields,
  resolveCalendarGridKeyboardAction,
  type TableCalendarEntry,
} from "./table-calendar-utils";
import { formatCellValue, isSingleSelectField } from "./table-format";

const MAX_VISIBLE_MONTH_LANES = 3;

export interface TablesCalendarViewProps {
  fields: TableField[];
  records: TableRecord[];
  totalRecords?: number;
  maxLimit?: number;
  hasActiveFilters?: boolean;
  loading?: boolean;
  viewYear?: number;
  viewMonth?: number;
  onViewMonthChange?: (year: number, month: number) => void;
  calendarConfig?: CalendarViewConfig;
  onChangeCalendarConfig?: (patch: Partial<CalendarViewConfig>) => void;
  onOpenRecordDetail: (record: TableRecord) => void;
  onCreateRecordOnDate?: (dateField: TableField, dateValue: string) => Promise<void>;
  onAddDateField?: () => void;
  onResetFilters?: () => void;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function TablesCalendarView({
  fields,
  records,
  totalRecords,
  maxLimit = 500,
  hasActiveFilters = false,
  loading = false,
  viewYear: controlledYear,
  viewMonth: controlledMonth,
  onViewMonthChange,
  calendarConfig = {},
  onChangeCalendarConfig,
  onOpenRecordDetail,
  onCreateRecordOnDate,
  onAddDateField,
  onResetFilters,
}: TablesCalendarViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const todayKey = useMemo(() => getTodayDateKey(), []);
  const todayParsed = useMemo(() => parseDateKey(todayKey)!, [todayKey]);

  const [internalYear, setInternalYear] = useState<number>(todayParsed.year);
  const [internalMonth, setInternalMonth] = useState<number>(todayParsed.month);
  const viewYear = controlledYear ?? internalYear;
  const viewMonth = controlledMonth ?? internalMonth;
  const updateViewMonth = (nextYear: number, nextMonth: number) => {
    setInternalYear(nextYear);
    setInternalMonth(nextMonth);
    onViewMonthChange?.(nextYear, nextMonth);
  };
  const [focusedDateKey, setFocusedDateKey] = useState<DateKey>(todayKey);
  const [localSubView, setLocalSubView] = useState<"month" | "agenda">("month");
  const [localWeekStartsOn, setLocalWeekStartsOn] = useState<WeekStartDay>(() =>
    locale.startsWith("zh") ? 1 : 0,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [undatedOpen, setUndatedOpen] = useState(false);
  const [overflowDateKey, setOverflowDateKey] = useState<DateKey | null>(null);
  const [creatingDateKey, setCreatingDateKey] = useState<DateKey | null>(null);

  const cellRefs = useRef<Map<DateKey, HTMLDivElement>>(new Map());
  const pendingFocusKeyRef = useRef<DateKey | null>(null);

  const subView: "month" | "agenda" = calendarConfig.sub_view ?? localSubView;
  const weekStartsOn: WeekStartDay = calendarConfig.week_starts_on ?? localWeekStartsOn;

  const resolved = useMemo(
    () => resolveCalendarFields(fields, calendarConfig),
    [fields, calendarConfig],
  );

  const { spanningItems, entries, undatedRecords } = useMemo(
    () => projectRecordsToCalendar(records, fields, resolved, locale),
    [records, fields, resolved, locale],
  );

  const weeks = useMemo(
    () => buildMonthGrid(viewYear, viewMonth, { weekStartsOn, todayKey }),
    [viewYear, viewMonth, weekStartsOn, todayKey],
  );

  const weekLayouts = useMemo(
    () =>
      weeks.map((week) =>
        packWeekSpanningBars(week, spanningItems, {
          maxVisibleLanes: MAX_VISIBLE_MONTH_LANES,
        }),
      ),
    [weeks, spanningItems],
  );

  const agendaGroups = useMemo(
    () => buildMonthlyAgendaGroups(entries, viewYear, viewMonth),
    [entries, viewYear, viewMonth],
  );

  const weekdayHeaders = useMemo(
    () => formatWeekdayHeaders(weekStartsOn, locale, "short"),
    [weekStartsOn, locale],
  );

  const monthHeading = useMemo(
    () => formatMonthHeading(viewYear, viewMonth, locale),
    [viewYear, viewMonth, locale],
  );

  const timeZoneBadge = useMemo(
    () =>
      formatTimeZoneBadge(
        getLocalTimeZone(),
        new Date(Date.UTC(viewYear, viewMonth, 15, 12, 0, 0)),
        locale,
      ),
    [locale, viewMonth, viewYear],
  );

  const canCreateOnDay = Boolean(onCreateRecordOnDate && isDateFieldWritable(resolved.dateField));
  const useDateTimeFormat = isDateTimeTableField(resolved.dateField);

  useEffect(() => {
    const targetKey = pendingFocusKeyRef.current;
    if (!targetKey) return;
    pendingFocusKeyRef.current = null;
    const node = cellRefs.current.get(targetKey);
    node?.focus();
  }, [focusedDateKey, viewYear, viewMonth]);

  function setSubView(mode: "month" | "agenda") {
    setLocalSubView(mode);
    onChangeCalendarConfig?.({ sub_view: mode });
  }

  function setWeekStartsOn(day: WeekStartDay) {
    setLocalWeekStartsOn(day);
    onChangeCalendarConfig?.({ week_starts_on: day });
  }

  function shiftMonth(delta: number) {
    const next = addMonths(viewYear, viewMonth, delta);
    updateViewMonth(next.year, next.month);
    setFocusedDateKey(makeDateKey(next.year, next.month, 1));
    setOverflowDateKey(null);
  }

  function jumpToToday() {
    const freshToday = getTodayDateKey();
    const parsed = parseDateKey(freshToday);
    if (!parsed) return;
    updateViewMonth(parsed.year, parsed.month);
    setFocusedDateKey(freshToday);
    setOverflowDateKey(null);
  }

  async function handleQuickCreateOnDay(dateKey: DateKey) {
    if (!onCreateRecordOnDate || !resolved.dateField || !canCreateOnDay || creatingDateKey) {
      return;
    }
    setCreatingDateKey(dateKey);
    try {
      const value = formatDateValueForField(dateKey, useDateTimeFormat);
      await onCreateRecordOnDate(resolved.dateField, value);
    } catch (err) {
      const human = formatHumanError(err, t, "tables.recordCreateFailed");
      toneToast.error(human.message);
    } finally {
      setCreatingDateKey(null);
    }
  }

  function handleGridKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return;
    if (isEditableKeyboardTarget(e.target)) return;

    const action = resolveCalendarGridKeyboardAction(e.key, focusedDateKey, weekStartsOn);
    if (action.type === "none") return;

    e.preventDefault();
    if (action.type === "today") {
      const freshToday = getTodayDateKey();
      pendingFocusKeyRef.current = freshToday;
      jumpToToday();
      return;
    }
    if (action.type === "subview") {
      setSubView(action.mode);
      return;
    }
    pendingFocusKeyRef.current = action.dateKey;
    setFocusedDateKey(action.dateKey);
    if (action.year !== viewYear || action.month !== viewMonth) {
      updateViewMonth(action.year, action.month);
      setOverflowDateKey(null);
    }
  }

  const dateFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => resolved.dateFields.map((f) => ({ value: f.field_key, label: f.name })),
    [resolved.dateFields],
  );

  const endDateFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__none__", label: t("tables.calendar.optionNone") },
      ...resolved.dateFields
        .filter((f) => f.field_key !== resolved.dateField?.field_key)
        .map((f) => ({ value: f.field_key, label: f.name })),
    ],
    [resolved.dateFields, resolved.dateField?.field_key, t],
  );

  const titleFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__auto__", label: t("tables.calendar.optionAuto") },
      ...fields.map((f) => ({ value: f.field_key, label: f.name })),
    ],
    [fields, t],
  );

  const colorFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__none__", label: t("tables.calendar.optionNone") },
      ...fields
        .filter((f) => isSingleSelectField(f))
        .map((f) => ({ value: f.field_key, label: f.name })),
    ],
    [fields, t],
  );

  // Graceful empty state when table has no date/datetime columns
  if (!resolved.dateField) {
    return (
      <ToneCard radius="lg" className="p-8">
        <ToneEmptyState
          icon={
            <CalendarDays
              className="h-8 w-8 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          title={t("tables.calendar.noDateFieldTitle")}
          description={t("tables.calendar.noDateFieldDesc")}
          action={
            onAddDateField ? (
              <ToneButton variant="primary" size="sm" onClick={onAddDateField}>
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.calendar.addDateField")}
              </ToneButton>
            ) : undefined
          }
        />
      </ToneCard>
    );
  }

  const isTruncated = typeof totalRecords === "number" && totalRecords > maxLimit;

  function renderEntryTitle(entry: TableCalendarEntry) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: entry.tone.dot }}
        />
        {entry.startTimeLabel && (
          <span className="tone-tabular shrink-0 font-normal">{entry.startTimeLabel}</span>
        )}
        <span className="truncate font-medium">{entry.title}</span>
        {entry.anomalyLevel !== "none" && (
          <AlertTriangle
            aria-hidden="true"
            className={toneCn(
              "h-3 w-3 shrink-0",
              entry.anomalyLevel === "critical"
                ? "text-[var(--tone-danger-ink)]"
                : "text-[var(--tone-warning-ink)]",
            )}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        )}
      </span>
    );
  }

  return (
    <div className="min-w-0 max-w-full space-y-2.5">
      {isTruncated && (
        <ToneAlert tone="info">
          {t("tables.calendar.truncatedNotice", {
            shown: records.length,
            total: totalRecords,
          })}
        </ToneAlert>
      )}

      {/* Calendar Navigation & Field Configuration Bar */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center gap-1">
            <ToneButton
              variant="secondary"
              size="icon-sm"
              aria-label={t("tables.calendar.prevMonth")}
              onClick={() => shiftMonth(-1)}
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
            <ToneButton variant="secondary" size="xs" onClick={jumpToToday}>
              {t("tables.calendar.today")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="icon-sm"
              aria-label={t("tables.calendar.nextMonth")}
              onClick={() => shiftMonth(1)}
            >
              <ChevronRight
                className="h-4 w-4"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </div>

          <h2
            aria-live="polite"
            className="tone-tabular inline-flex items-center gap-1.5 px-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
          >
            <span>{monthHeading}</span>
            {loading && <ToneSpinner size="xs" />}
          </h2>

          {resolved.dateFields.length > 1 ? (
            <div className="w-36">
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={resolved.dateField.field_key}
                options={dateFieldOptions}
                aria-label={t("tables.calendar.dateField")}
                onValueChange={(val) =>
                  onChangeCalendarConfig?.({
                    date_field: val,
                    ...(calendarConfig.end_date_field === val
                      ? { end_date_field: "__none__" }
                      : {}),
                  })
                }
              />
            </div>
          ) : (
            <ToneBadge tone="neutral" size="sm">
              <CalendarIcon
                className="h-3 w-3"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {resolved.dateField.name}
            </ToneBadge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {undatedRecords.length > 0 && (
            <TonePopover
              open={undatedOpen}
              onOpenChange={setUndatedOpen}
              locale={toneLocale}
              align="end"
              title={t("tables.calendar.undatedTitle")}
              showClose
              className="w-80 max-w-[calc(100vw-1.5rem)]"
              trigger={
                <ToneButton
                  variant="ghost"
                  size="xs"
                  className="gap-1.5 text-[var(--tone-ink-secondary)]"
                >
                  <Inbox
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="tone-tabular">
                    {t("tables.calendar.undatedBtn", { count: undatedRecords.length })}
                  </span>
                </ToneButton>
              }
            >
              <div className="space-y-2">
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("tables.calendar.undatedHint")}
                </p>
                <div className="tone-scrollbar max-h-60 space-y-1 overflow-y-auto">
                  {undatedRecords.map((rec) => {
                    const rawTitle = resolved.titleField
                      ? getRecordFieldValue(rec, resolved.titleField)
                      : undefined;
                    const label =
                      resolved.titleField &&
                      rawTitle !== null &&
                      rawTitle !== undefined &&
                      String(rawTitle).trim()
                        ? formatCellValue(resolved.titleField, rawTitle, rec, locale)
                        : `#${rec.auto_number}`;
                    return (
                      <button
                        key={rec.id}
                        type="button"
                        onClick={() => {
                          setUndatedOpen(false);
                          onOpenRecordDetail(rec);
                        }}
                        className="tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] px-2 py-1.5 text-left text-[length:var(--tone-text-xs)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                      >
                        <span className="truncate font-medium">{label}</span>
                        <span className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]">
                          #{rec.auto_number}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </TonePopover>
          )}

          <ToneSegmentedControl
            size="sm"
            variant="track"
            locale={toneLocale}
            aria-label={t("tables.calendar.modeSwitcherAria")}
            value={subView}
            onChange={setSubView}
            options={[
              {
                value: "month",
                label: t("tables.calendar.modeMonth"),
                icon: (
                  <CalendarDays
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
              },
              {
                value: "agenda",
                label: t("tables.calendar.modeAgenda"),
                icon: (
                  <List
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
              },
            ]}
          />

          <TonePopover
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            locale={toneLocale}
            align="end"
            title={t("tables.calendar.settings")}
            showClose
            className="w-72 max-w-[calc(100vw-1.5rem)]"
            trigger={
              <ToneButton
                variant="secondary"
                size="xs"
                aria-label={t("tables.calendar.settings")}
                className="gap-1.5"
              >
                <SlidersHorizontal
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="hidden sm:inline">{t("tables.calendar.settings")}</span>
              </ToneButton>
            }
          >
            <div className="space-y-3">
              <div className="space-y-1.5">
                <ToneLabel>{t("tables.calendar.dateField")}</ToneLabel>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={resolved.dateField.field_key}
                  options={dateFieldOptions}
                  onValueChange={(val) =>
                    onChangeCalendarConfig?.({
                      date_field: val,
                      ...(calendarConfig.end_date_field === val
                        ? { end_date_field: "__none__" }
                        : {}),
                    })
                  }
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{t("tables.calendar.endDateField")}</ToneLabel>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={resolved.endDateField?.field_key ?? "__none__"}
                  options={endDateFieldOptions}
                  onValueChange={(val) =>
                    onChangeCalendarConfig?.({
                      end_date_field: val,
                    })
                  }
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{t("tables.calendar.titleField")}</ToneLabel>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={calendarConfig.title_field ?? "__auto__"}
                  options={titleFieldOptions}
                  onValueChange={(val) =>
                    onChangeCalendarConfig?.({
                      title_field: val === "__auto__" ? undefined : val,
                    })
                  }
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel>{t("tables.calendar.colorField")}</ToneLabel>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={resolved.colorField?.field_key ?? "__none__"}
                  options={colorFieldOptions}
                  onValueChange={(val) =>
                    onChangeCalendarConfig?.({
                      color_field: val,
                    })
                  }
                />
              </div>

              <div className="space-y-1.5 border-t border-[var(--tone-border-subtle)] pt-2.5">
                <ToneLabel>{t("tables.calendar.weekStartsOn")}</ToneLabel>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={String(weekStartsOn)}
                  options={[
                    { value: "1", label: t("tables.calendar.weekStartMonday") },
                    { value: "0", label: t("tables.calendar.weekStartSunday") },
                  ]}
                  onValueChange={(val) => setWeekStartsOn(val === "0" ? 0 : 1)}
                />
              </div>

              <div className="flex items-center gap-1.5 border-t border-[var(--tone-border-subtle)] pt-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                <Clock
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">{timeZoneBadge}</span>
              </div>
            </div>
          </TonePopover>
        </div>
      </div>

      {subView === "month" ? (
        <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
          <div
            role="grid"
            aria-label={t("tables.calendar.gridAria")}
            onKeyDown={handleGridKeyDown}
            className="min-w-0"
          >
            {/* Weekday header row */}
            <div
              role="row"
              className="grid grid-cols-7 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
            >
              {weekdayHeaders.map((label, idx) => (
                <div
                  key={`${weekStartsOn}-${idx}`}
                  role="columnheader"
                  className="px-2 py-2 text-center text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]"
                >
                  {label}
                </div>
              ))}
            </div>

            {/* 6-week matrix */}
            <div className="divide-y divide-[var(--tone-border)]">
              {weeks.map((week, wIdx) => {
                const layout = weekLayouts[wIdx]!;
                const lanesUsed = Math.min(layout.totalLanes, MAX_VISIBLE_MONTH_LANES);
                return (
                  <div
                    key={week.startKey}
                    role="row"
                    className="relative grid min-h-[116px] grid-cols-7 divide-x divide-[var(--tone-border)]"
                  >
                    {/* Day cell layer */}
                    {week.days.map((cell, colIdx) => {
                      const isFocused = cell.dateKey === focusedDateKey;
                      const overflowCount = layout.overflowByDay[colIdx] ?? 0;
                      const dayAllItems = layout.allItemsByDay[colIdx] ?? [];
                      const isCreatingHere = creatingDateKey === cell.dateKey;

                      return (
                        <div
                          key={cell.dateKey}
                          ref={(node) => {
                            if (node) cellRefs.current.set(cell.dateKey, node);
                            else cellRefs.current.delete(cell.dateKey);
                          }}
                          role="gridcell"
                          tabIndex={isFocused ? 0 : -1}
                          aria-selected={isFocused}
                          aria-current={cell.isToday ? "date" : undefined}
                          aria-label={formatDayAgendaHeading(cell.dateKey, locale)}
                          onFocus={() => setFocusedDateKey(cell.dateKey)}
                          className={toneCn(
                            "tone-focus group relative flex min-w-0 flex-col justify-between p-1.5 transition-colors duration-[var(--tone-dur-micro)]",
                            cell.inCurrentMonth
                              ? "bg-[var(--tone-bg-surface)]"
                              : "bg-[var(--tone-bg-subtle)]",
                            cell.isWeekend && cell.inCurrentMonth && "bg-[var(--tone-bg)]",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className={toneCn(
                                "tone-tabular inline-flex h-6 min-w-6 items-center justify-center rounded-[var(--tone-radius-pill)] px-1 text-[length:var(--tone-text-xs)] font-medium",
                                cell.isToday
                                  ? "bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                                  : cell.inCurrentMonth
                                    ? "text-[var(--tone-ink)]"
                                    : "text-[var(--tone-ink-muted)]",
                              )}
                            >
                              {cell.day}
                            </span>

                            {canCreateOnDay && (
                              <ToneTooltip
                                content={t("tables.calendar.addOnDay", { date: cell.dateKey })}
                              >
                                <ToneButton
                                  variant="ghost"
                                  size="icon-sm"
                                  disabled={Boolean(creatingDateKey)}
                                  loading={isCreatingHere}
                                  aria-label={t("tables.calendar.addOnDay", { date: cell.dateKey })}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    void handleQuickCreateOnDay(cell.dateKey);
                                  }}
                                  className="h-6 w-6 opacity-0 transition-opacity duration-[var(--tone-dur-micro)] group-hover:opacity-100 focus-visible:opacity-100"
                                >
                                  <Plus
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                </ToneButton>
                              </ToneTooltip>
                            )}
                          </div>

                          {/* Spacer reserving space for spanning bars */}
                          <div
                            aria-hidden="true"
                            style={{ minHeight: `${Math.max(lanesUsed, 1) * 26}px` }}
                          />

                          {/* +N more overflow trigger */}
                          <div className="min-h-[22px]">
                            {overflowCount > 0 && (
                              <TonePopover
                                open={overflowDateKey === cell.dateKey}
                                onOpenChange={(open) =>
                                  setOverflowDateKey(open ? cell.dateKey : null)
                                }
                                locale={toneLocale}
                                align="start"
                                title={t("tables.calendar.dayRecordsTitle", {
                                  date: formatDayAgendaHeading(cell.dateKey, locale),
                                })}
                                showClose
                                className="w-72 max-w-[calc(100vw-1.5rem)]"
                                trigger={
                                  <button
                                    type="button"
                                    onClick={(ev) => ev.stopPropagation()}
                                    className="tone-focus tone-tabular w-full rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-left text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                                  >
                                    {t("tables.calendar.moreCount", { count: overflowCount })}
                                  </button>
                                }
                              >
                                <div className="tone-scrollbar max-h-64 space-y-1 overflow-y-auto">
                                  {dayAllItems.map((item) => {
                                    const entry = item.data;
                                    return (
                                      <button
                                        key={item.id}
                                        type="button"
                                        onClick={() => {
                                          setOverflowDateKey(null);
                                          onOpenRecordDetail(entry.record);
                                        }}
                                        style={{
                                          backgroundColor: entry.tone.bg,
                                          borderColor: entry.tone.border,
                                          color: entry.tone.text,
                                        }}
                                        className="tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border px-2 py-1.5 text-left text-[length:var(--tone-text-xs)] transition-opacity duration-[var(--tone-dur-micro)] hover:opacity-90"
                                      >
                                        {renderEntryTitle(entry)}
                                        <span className="tone-tabular shrink-0 font-normal">
                                          #{entry.record.auto_number}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </TonePopover>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {/* Spanning bars overlay (pointer-events-none wrapper, clickable buttons) */}
                    {layout.visibleSegments.length > 0 && (
                      <div
                        className="pointer-events-none absolute inset-x-0 top-8 grid grid-cols-7 gap-y-1 px-1"
                        style={{
                          gridTemplateRows: `repeat(${MAX_VISIBLE_MONTH_LANES}, minmax(22px, auto))`,
                        }}
                      >
                        {layout.visibleSegments.map((seg) => {
                          const entry = seg.item.data;
                          return (
                            <button
                              key={`${week.startKey}:${seg.item.id}:${seg.lane}`}
                              type="button"
                              onClick={() => onOpenRecordDetail(entry.record)}
                              title={
                                entry.isMultiDay
                                  ? `${entry.title} (${t("tables.calendar.rangeSpan", {
                                      start: entry.startKey,
                                      end: entry.endKey,
                                    })})`
                                  : entry.title
                              }
                              style={{
                                gridColumn: `${seg.startCol + 1} / span ${seg.span}`,
                                gridRow: seg.lane + 1,
                                backgroundColor: entry.tone.bg,
                                borderColor: entry.tone.border,
                                color: entry.tone.text,
                              }}
                              className={toneCn(
                                "tone-focus pointer-events-auto mx-0.5 flex h-[22px] min-w-0 items-center truncate border px-1.5 text-left text-[length:var(--tone-text-xs)] leading-none transition-opacity duration-[var(--tone-dur-micro)] hover:opacity-85",
                                seg.continuesBefore
                                  ? "rounded-l-none border-l-0"
                                  : "rounded-l-[var(--tone-radius-sm)]",
                                seg.continuesAfter
                                  ? "rounded-r-none border-r-0"
                                  : "rounded-r-[var(--tone-radius-sm)]",
                              )}
                            >
                              {renderEntryTitle(entry)}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <span>{t("tables.calendar.keyboardHint")}</span>
            <span className="tone-tabular">{timeZoneBadge}</span>
          </div>
        </ToneCard>
      ) : (
        /* Agenda Sub-View */
        <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
          {agendaGroups.length === 0 ? (
            <div className="p-8">
              <ToneEmptyState
                icon={
                  <CalendarIcon
                    className="h-7 w-7 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                title={t("tables.calendar.emptyMonthTitle")}
                description={t("tables.calendar.emptyMonthDesc")}
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <ToneButton variant="secondary" size="sm" onClick={jumpToToday}>
                      {t("tables.calendar.today")}
                    </ToneButton>
                    {hasActiveFilters && onResetFilters && (
                      <ToneButton variant="secondary" size="sm" onClick={onResetFilters}>
                        {t("tables.calendar.resetFilters")}
                      </ToneButton>
                    )}
                  </div>
                }
              />
            </div>
          ) : (
            <div className="divide-y divide-[var(--tone-border)]">
              {agendaGroups.map((group) => {
                const isTodayGroup = group.dateKey === todayKey;
                return (
                  <section
                    key={group.dateKey}
                    aria-label={formatDayAgendaHeading(group.dateKey, locale)}
                    className="p-3 sm:p-4"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h3 className="tone-tabular text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                          {formatDayAgendaHeading(group.dateKey, locale)}
                        </h3>
                        {isTodayGroup && (
                          <ToneBadge tone="info" size="sm">
                            {t("tables.calendar.today")}
                          </ToneBadge>
                        )}
                      </div>

                      {canCreateOnDay && (
                        <ToneButton
                          variant="ghost"
                          size="xs"
                          disabled={Boolean(creatingDateKey)}
                          loading={creatingDateKey === group.dateKey}
                          aria-label={t("tables.calendar.addOnDay", { date: group.dateKey })}
                          onClick={() => void handleQuickCreateOnDay(group.dateKey)}
                        >
                          <Plus
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("tables.newRow")}
                        </ToneButton>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      {group.entries.map((entry) => (
                        <button
                          key={entry.record.id}
                          type="button"
                          onClick={() => onOpenRecordDetail(entry.record)}
                          style={{
                            backgroundColor: entry.tone.bg,
                            borderColor: entry.tone.border,
                            color: entry.tone.text,
                          }}
                          className="tone-focus flex w-full flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border px-3 py-2 text-left text-[length:var(--tone-text-xs)] transition-opacity duration-[var(--tone-dur-micro)] hover:opacity-90"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            {renderEntryTitle(entry)}
                            {entry.isMultiDay && (
                              <div className="tone-tabular pl-3 text-[length:var(--tone-text-xs)] font-normal">
                                {t("tables.calendar.rangeSpan", {
                                  start: entry.startKey,
                                  end: entry.endKey,
                                })}
                              </div>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {entry.colorLabel && (
                              <ToneBadge tone="neutral" size="sm">
                                {entry.colorLabel}
                              </ToneBadge>
                            )}
                            <span className="tone-tabular font-normal">
                              #{entry.record.auto_number}
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </ToneCard>
      )}
    </div>
  );
}
