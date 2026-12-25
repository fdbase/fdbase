import type { Gantt as VTableGanttInstance, GanttConstructorOptions } from "@visactor/vtable-gantt";
import { GanttChart, Plus, SlidersHorizontal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { TonePopover } from "@/components/ui/popover";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { getTodayDateKey, toDateKey } from "@/lib/calendar-grid";
import { useI18n } from "@/lib/i18n";
import { getRecordFieldValue, type GanttViewConfig, type GanttZoomScale } from "@/lib/tables-ux";
import type { TableField, TableRecord } from "@/types";
import {
  isDateFieldWritable,
  isDateTimeTableField,
  replaceDateKeyPreservingTime,
} from "./table-calendar-utils";
import { getSelectToneStyle, isSingleSelectField } from "./table-format";
import {
  buildGanttTimelineScales,
  projectRecordsToGanttTasks,
  resolveGanttFields,
} from "./table-gantt-utils";
import { isCanvas2DSupported } from "./vtable-grid-utils";
import {
  observeToneThemeChanges,
  resolveGanttToneTheme,
  resolveVTableTonePalette,
  type VTableTonePalette,
} from "./vtable-tone-theme";

export interface TablesGanttViewProps {
  fields: TableField[];
  records: TableRecord[];
  hasActiveFilters?: boolean;
  ganttConfig?: GanttViewConfig;
  onChangeGanttConfig?: (patch: Partial<GanttViewConfig>) => void;
  onOpenRecordDetail: (record: TableRecord) => void;
  onRescheduleRecord?: (
    record: TableRecord,
    patch: Record<string, unknown>,
  ) => Promise<boolean | void>;
  onAddDateField?: () => void;
  onResetFilters?: () => void;
}

function resolveGanttBarColorForStatus(
  statusColor: string | undefined,
  palette: VTableTonePalette,
): { barColor: string; borderColor: string } {
  switch (statusColor) {
    case "green":
    case "emerald":
      return { barColor: palette.successSoft, borderColor: palette.successInk };
    case "amber":
    case "yellow":
    case "orange":
      return { barColor: palette.warningSoft, borderColor: palette.warningInk };
    case "red":
    case "rose":
      return { barColor: palette.dangerSoft, borderColor: palette.dangerInk };
    case "blue":
    case "cyan":
    case "indigo":
      return { barColor: palette.infoSoft, borderColor: palette.infoInk };
    default:
      return { barColor: palette.accentSoft, borderColor: palette.accent };
  }
}

export function TablesGanttView({
  fields,
  records,
  hasActiveFilters = false,
  ganttConfig = {},
  onChangeGanttConfig,
  onOpenRecordDetail,
  onRescheduleRecord,
  onAddDateField,
  onResetFilters,
}: TablesGanttViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const [localZoom, setLocalZoom] = useState<GanttZoomScale>("week");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [palette, setPalette] = useState<VTableTonePalette>(() => resolveVTableTonePalette());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasSupported = useMemo(() => isCanvas2DSupported(), []);

  const zoom: GanttZoomScale = ganttConfig.zoom ?? localZoom;
  const setZoom = (next: GanttZoomScale) => {
    setLocalZoom(next);
    onChangeGanttConfig?.({ zoom: next });
  };

  const resolved = useMemo(() => resolveGanttFields(fields, ganttConfig), [fields, ganttConfig]);

  const { tasks, unscheduledCount, minDate, maxDate } = useMemo(
    () => projectRecordsToGanttTasks(records, resolved, locale),
    [locale, records, resolved],
  );

  const taskById = useMemo(() => {
    const map = new Map<string, TableRecord>();
    for (const item of tasks) map.set(item.id, item.record);
    return map;
  }, [tasks]);

  useEffect(() => {
    if (!canvasSupported) return;
    return observeToneThemeChanges((next) => setPalette(next));
  }, [canvasSupported]);

  const latestGanttRef = useRef({
    onOpenRecordDetail,
    onRescheduleRecord,
    resolved,
    taskById,
    t,
  });
  useEffect(() => {
    latestGanttRef.current = {
      onOpenRecordDetail,
      onRescheduleRecord,
      resolved,
      taskById,
      t,
    };
  }, [onOpenRecordDetail, onRescheduleRecord, resolved, t, taskById]);

  // Mount VisActor VTable-Gantt on Canvas-capable browsers
  useEffect(() => {
    if (!canvasSupported || tasks.length === 0 || !containerRef.current) return;
    let disposed = false;
    let instance: VTableGanttInstance | null = null;

    void import("@visactor/vtable-gantt").then(({ Gantt }) => {
      if (disposed || !containerRef.current) return;
      const ganttTheme = resolveGanttToneTheme(palette);
      const { colWidth, scales } = buildGanttTimelineScales(zoom);
      const canDragReschedule = Boolean(
        latestGanttRef.current.onRescheduleRecord &&
        isDateFieldWritable(latestGanttRef.current.resolved.startField),
      );
      const ganttRecords = tasks.map((item) => ({
        id: item.id,
        title: item.title,
        start: item.start,
        end: item.end,
        status: item.statusLabel ?? "—",
        statusColor: item.statusColor,
        locked: Boolean(item.record.locked),
      }));

      const options: GanttConstructorOptions = {
        records: ganttRecords,
        taskListTable: {
          columns: [
            {
              field: "title",
              title: resolved.titleField?.name ?? t("tables.gantt.taskCol"),
              width: 210,
            },
            {
              field: "start",
              title: resolved.startField?.name ?? t("tables.gantt.startCol"),
              width: 108,
            },
            {
              field: "end",
              title: resolved.endField?.name ?? t("tables.gantt.endCol"),
              width: 108,
            },
          ],
          tableWidth: 320,
          minTableWidth: 220,
          maxTableWidth: 480,
          theme: ganttTheme.tableTheme,
        },
        frame: {
          outerFrameStyle: {
            borderLineWidth: 1,
            borderColor: ganttTheme.frameBorderColor,
            cornerRadius: 8,
          },
          verticalSplitLine: {
            lineColor: ganttTheme.frameBorderColor,
            lineWidth: 1,
          },
          verticalSplitLineMoveable: true,
        },
        grid: ganttTheme.grid,
        headerRowHeight: 40,
        rowHeight: 42,
        taskBar: {
          startDateField: "start",
          endDateField: "end",
          labelText: "{title}",
          moveable: canDragReschedule
            ? (args: { taskRecord?: { locked?: boolean } }) => !args?.taskRecord?.locked
            : false,
          resizable: canDragReschedule
            ? (args: { taskRecord?: { locked?: boolean } }) => !args?.taskRecord?.locked
            : false,
          labelTextStyle: {
            fontFamily: palette.fontSans,
            fontSize: 12,
            color: ganttTheme.taskBar.labelColor,
            textOverflow: "ellipsis",
          },
          barStyle: (args: { taskRecord?: { statusColor?: string } }) => {
            const colors = resolveGanttBarColorForStatus(args?.taskRecord?.statusColor, palette);
            return {
              width: 22,
              barColor: colors.barColor,
              completedBarColor: colors.borderColor,
              cornerRadius: 6,
              borderLineWidth: 1,
              borderColor: colors.borderColor,
            };
          },
        },
        timelineHeader: {
          colWidth,
          backgroundColor: ganttTheme.timelineHeader.backgroundColor,
          horizontalLine: ganttTheme.timelineHeader.horizontalLine,
          verticalLine: ganttTheme.timelineHeader.verticalLine,
          scales: scales.map((s) => ({
            unit: s.unit,
            step: s.step,
            style: {
              fontSize: 12,
              fontWeight: "600",
              color: ganttTheme.timelineHeader.textColor,
              fontFamily: ganttTheme.timelineHeader.fontFamily,
            },
          })),
        },
        markLine: [
          {
            date: getTodayDateKey(),
            style: {
              lineWidth: 1.5,
              lineColor: ganttTheme.markLineColor,
            },
          },
        ],
      };

      instance = new Gantt(containerRef.current, options);
      instance.on("click_task_bar", (args: { record?: { id?: string } }) => {
        const id = args?.record?.id;
        const rec = id ? latestGanttRef.current.taskById.get(id) : undefined;
        if (rec) latestGanttRef.current.onOpenRecordDetail(rec);
      });
      instance.on(
        "change_date_range",
        (args: { startDate?: Date; endDate?: Date; record?: { id?: string } }) => {
          const cur = latestGanttRef.current;
          const id = args?.record?.id;
          const rec = id ? cur.taskById.get(id) : undefined;
          const startField = cur.resolved.startField;
          const endField = cur.resolved.endField;
          if (
            !rec ||
            rec.locked ||
            !cur.onRescheduleRecord ||
            !startField ||
            !isDateFieldWritable(startField)
          ) {
            return;
          }
          if (!(args.startDate instanceof Date) || Number.isNaN(args.startDate.getTime())) return;
          const nextStartKey = toDateKey(args.startDate);
          const patch: Record<string, unknown> = {
            [startField.field_key]: replaceDateKeyPreservingTime(
              getRecordFieldValue(rec, startField),
              nextStartKey,
              isDateTimeTableField(startField),
            ),
          };
          if (
            endField &&
            isDateFieldWritable(endField) &&
            args.endDate instanceof Date &&
            !Number.isNaN(args.endDate.getTime())
          ) {
            const nextEndKey = toDateKey(args.endDate);
            patch[endField.field_key] = replaceDateKeyPreservingTime(
              getRecordFieldValue(rec, endField),
              nextEndKey,
              isDateTimeTableField(endField),
            );
          }
          void cur.onRescheduleRecord(rec, patch).then((ok) => {
            if (ok !== false) {
              toneToast.success(cur.t("tables.calendar.rescheduledToast", { date: nextStartKey }));
            }
          });
        },
      );
    });

    return () => {
      disposed = true;
      instance?.release();
    };
  }, [
    canvasSupported,
    palette,
    resolved.endField?.name,
    resolved.startField?.name,
    resolved.titleField?.name,
    t,
    tasks,
    zoom,
  ]);

  const dateFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => resolved.dateFields.map((f) => ({ value: f.field_key, label: f.name })),
    [resolved.dateFields],
  );
  const endDateFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__none__", label: t("tables.calendar.optionNone") },
      ...resolved.dateFields
        .filter((f) => f.field_key !== resolved.startField?.field_key)
        .map((f) => ({ value: f.field_key, label: f.name })),
    ],
    [resolved.dateFields, resolved.startField?.field_key, t],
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

  if (!resolved.startField) {
    return (
      <ToneCard radius="lg" className="p-8">
        <ToneEmptyState
          icon={
            <GanttChart
              className="h-8 w-8 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          title={t("tables.gantt.noDateFieldTitle")}
          description={t("tables.gantt.noDateFieldDesc")}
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

  const totalSpanDays =
    minDate && maxDate
      ? Math.max(
          1,
          Math.round(
            (Date.parse(`${maxDate}T00:00:00Z`) - Date.parse(`${minDate}T00:00:00Z`)) / 86_400_000,
          ) + 1,
        )
      : 1;

  return (
    <div className="min-w-0 max-w-full space-y-2.5">
      {/* Gantt Top Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ToneSegmentedControl
            size="sm"
            variant="track"
            locale={toneLocale}
            aria-label={t("tables.gantt.zoomAria")}
            value={zoom}
            onChange={(val) => setZoom(val as GanttZoomScale)}
            options={[
              { value: "day", label: t("tables.gantt.zoom.day") },
              { value: "week", label: t("tables.gantt.zoom.week") },
              { value: "month", label: t("tables.gantt.zoom.month") },
            ]}
          />
          <ToneBadge tone="neutral" size="sm" className="tone-tabular">
            {t("tables.gantt.scheduledCount", { count: tasks.length })}
          </ToneBadge>
          {unscheduledCount > 0 && (
            <ToneBadge tone="warning" size="sm" className="tone-tabular">
              {t("tables.gantt.unscheduledCount", { count: unscheduledCount })}
            </ToneBadge>
          )}
        </div>

        <TonePopover
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          locale={toneLocale}
          align="end"
          title={t("tables.gantt.settingsTitle")}
          showClose
          className="w-72 max-w-[calc(100vw-1.5rem)]"
          trigger={
            <ToneButton variant="secondary" size="xs" className="gap-1.5">
              <SlidersHorizontal
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("tables.gantt.settingsTitle")}</span>
            </ToneButton>
          }
        >
          <div className="space-y-3">
            <div className="space-y-1.5">
              <ToneLabel>{t("tables.gantt.startField")}</ToneLabel>
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={resolved.startField.field_key}
                options={dateFieldOptions}
                onValueChange={(val) =>
                  onChangeGanttConfig?.({
                    start_date_field: val,
                    ...(ganttConfig.end_date_field === val ? { end_date_field: "__none__" } : {}),
                  })
                }
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel>{t("tables.gantt.endField")}</ToneLabel>
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={resolved.endField?.field_key ?? "__none__"}
                options={endDateFieldOptions}
                onValueChange={(val) => onChangeGanttConfig?.({ end_date_field: val })}
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel>{t("tables.gantt.titleField")}</ToneLabel>
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={ganttConfig.title_field ?? "__auto__"}
                options={titleFieldOptions}
                onValueChange={(val) =>
                  onChangeGanttConfig?.({ title_field: val === "__auto__" ? undefined : val })
                }
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel>{t("tables.gantt.colorField")}</ToneLabel>
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={resolved.colorField?.field_key ?? "__none__"}
                options={colorFieldOptions}
                onValueChange={(val) => onChangeGanttConfig?.({ color_field: val })}
              />
            </div>
          </div>
        </TonePopover>
      </div>

      {tasks.length === 0 ? (
        <ToneCard radius="lg" className="p-8">
          <ToneEmptyState
            icon={
              <GanttChart
                className="h-8 w-8 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            }
            title={t("tables.gantt.emptyTasksTitle")}
            description={t("tables.gantt.emptyTasksDesc")}
            action={
              hasActiveFilters && onResetFilters ? (
                <ToneButton variant="secondary" size="sm" onClick={onResetFilters}>
                  {t("tables.showAllRows")}
                </ToneButton>
              ) : undefined
            }
          />
        </ToneCard>
      ) : canvasSupported ? (
        <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
          <div
            ref={containerRef}
            data-testid="tables-gantt-canvas"
            style={{ height: `${Math.max(360, Math.min(620, 96 + tasks.length * 42))}px` }}
            className="w-full"
          />
        </ToneCard>
      ) : (
        <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden p-3">
          <div
            role="list"
            aria-label={t("tables.gantt.timelineAria")}
            className="divide-y divide-[var(--tone-border-subtle)]"
          >
            {tasks.map((task) => {
              const offsetDays = minDate
                ? Math.max(
                    0,
                    Math.round(
                      (Date.parse(`${task.start}T00:00:00Z`) - Date.parse(`${minDate}T00:00:00Z`)) /
                        86_400_000,
                    ),
                  )
                : 0;
              const leftPct = (offsetDays / totalSpanDays) * 100;
              const widthPct = Math.max(6, (task.durationDays / totalSpanDays) * 100);
              const tone = getSelectToneStyle(task.statusColor, task.id);
              return (
                <div
                  key={task.id}
                  role="listitem"
                  className="grid grid-cols-1 items-center gap-2 py-2 sm:grid-cols-[220px_1fr]"
                >
                  <button
                    type="button"
                    data-gantt-task={task.id}
                    onClick={() => onOpenRecordDetail(task.record)}
                    className="tone-focus flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] px-2 py-1 text-left text-[length:var(--tone-text-xs)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                  >
                    <span className="truncate font-medium">{task.title}</span>
                    <span className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]">
                      {task.start}
                    </span>
                  </button>
                  <div className="relative h-7 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)]">
                    <button
                      type="button"
                      onClick={() => onOpenRecordDetail(task.record)}
                      style={{
                        left: `${Math.min(92, leftPct)}%`,
                        width: `${Math.min(100 - Math.min(92, leftPct), widthPct)}%`,
                        backgroundColor: tone.bg,
                        borderColor: tone.border,
                        color: tone.text,
                      }}
                      className="tone-focus absolute top-1 bottom-1 flex items-center truncate rounded-[var(--tone-radius-sm)] border px-2 text-[length:var(--tone-text-xs)] font-medium"
                    >
                      <span className="truncate">
                        {task.title} ({task.durationDays}d)
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </ToneCard>
      )}
    </div>
  );
}
