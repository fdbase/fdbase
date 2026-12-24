import { AlertTriangle, Clock, MapPin, Repeat } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";

import { getCalendarColorStyle } from "@/components/calendar/calendar-styles";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { TonePopover } from "@/components/ui/popover";
import {
  addDaysToDateKey,
  addMonthsToDateKey,
  buildMonthMatrix,
  buildWeekDates,
  formatDateLabel,
  formatTimeInTz,
  formatWeekdayShort,
  getOccurrenceDateSpan,
  getTimeMinutesInTz,
  groupOccurrencesByDate,
  isAllDayOrMultiDay,
  layoutTimedEventsForDay,
  packAllDayBars,
} from "@/lib/ext-calendar-grid";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { EventOccurrence } from "@/types/calendar";

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const HOUR_HEIGHT_PX = 56;

export interface CalendarGridCommonProps {
  occurrences: EventOccurrence[];
  anchorDateKey: string;
  focusedDateKey: string;
  todayDateKey: string;
  displayTz: string;
  onFocusDate: (dateKey: string) => void;
  onSelectOccurrence: (occ: EventOccurrence) => void;
  onQuickCreateSlot: (dateKey: string, startHour?: number, isAllDay?: boolean) => void;
}

export function CalendarMonthGrid({
  occurrences,
  anchorDateKey,
  focusedDateKey,
  todayDateKey,
  displayTz,
  onFocusDate,
  onSelectOccurrence,
  onQuickCreateSlot,
}: CalendarGridCommonProps) {
  const { locale, toneLocale, t } = useI18n();
  const cellRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const weeks = useMemo(
    () => buildMonthMatrix(anchorDateKey, todayDateKey, 1),
    [anchorDateKey, todayDateKey],
  );

  const weekdayHeaders = useMemo(
    () => weeks[0].map((cell) => formatWeekdayShort(cell.dateKey, locale)),
    [locale, weeks],
  );

  const singleDayTimedByDate = useMemo(() => {
    const map = new Map<string, EventOccurrence[]>();
    for (const occ of occurrences) {
      if (isAllDayOrMultiDay(occ, displayTz)) continue;
      const span = getOccurrenceDateSpan(occ, displayTz);
      const list = map.get(span.startDate) ?? [];
      list.push(occ);
      map.set(span.startDate, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.start_utc.localeCompare(b.start_utc));
    }
    return map;
  }, [displayTz, occurrences]);

  const allDayOrMulti = useMemo(
    () => occurrences.filter((occ) => isAllDayOrMultiDay(occ, displayTz)),
    [displayTz, occurrences],
  );

  function handleCellKeyDown(e: KeyboardEvent<HTMLDivElement>, dateKey: string) {
    if (isImeComposing(e)) return;
    let next: string | null = null;
    if (e.key === "ArrowLeft") next = addDaysToDateKey(dateKey, -1);
    else if (e.key === "ArrowRight") next = addDaysToDateKey(dateKey, 1);
    else if (e.key === "ArrowUp") next = addDaysToDateKey(dateKey, -7);
    else if (e.key === "ArrowDown") next = addDaysToDateKey(dateKey, 7);
    else if (e.key === "Home") {
      const week = buildWeekDates(dateKey, 1);
      next = week[0];
    } else if (e.key === "End") {
      const week = buildWeekDates(dateKey, 1);
      next = week[6];
    } else if (e.key === "PageUp") next = addMonthsToDateKey(dateKey, -1);
    else if (e.key === "PageDown") next = addMonthsToDateKey(dateKey, 1);
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onQuickCreateSlot(dateKey, 9, false);
      return;
    }

    if (next) {
      e.preventDefault();
      onFocusDate(next);
      window.requestAnimationFrame(() => {
        cellRefs.current.get(next!)?.focus();
      });
    }
  }

  return (
    <div
      role="grid"
      aria-label={t("calendar.ariaGridLabel")}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--tone-bg-surface)]"
    >
      <div
        role="row"
        className="grid grid-cols-7 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
      >
        {weekdayHeaders.map((label, idx) => (
          <div
            key={idx}
            role="columnheader"
            className="px-2 py-2 text-center text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]"
          >
            {label}
          </div>
        ))}
      </div>

      <div className="grid flex-1 grid-rows-6 divide-y divide-[var(--tone-border)] overflow-y-auto">
        {weeks.map((week, wIdx) => {
          const weekKeys = week.map((c) => c.dateKey);
          const packed = packAllDayBars(allDayOrMulti, weekKeys, displayTz, 2);

          return (
            <div key={wIdx} role="row" className="relative flex min-h-[112px] flex-col">
              {/* Day number header + cell grid */}
              <div className="grid flex-1 grid-cols-7 divide-x divide-[var(--tone-border)]">
                {week.map((cell, cIdx) => {
                  const isFocused = cell.dateKey === focusedDateKey;
                  const timedForDay = singleDayTimedByDate.get(cell.dateKey) ?? [];
                  const maxTimed = Math.max(1, 3 - packed.laneCount);
                  const visibleTimed = timedForDay.slice(0, maxTimed);
                  const hiddenCount =
                    packed.overflowByCol[cIdx] +
                    Math.max(0, timedForDay.length - visibleTimed.length);
                  const allEventsOnDay = [...packed.barsByCol[cIdx], ...timedForDay];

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
                      aria-label={formatDateLabel(cell.dateKey, locale)}
                      onFocus={() => onFocusDate(cell.dateKey)}
                      onKeyDown={(e) => handleCellKeyDown(e, cell.dateKey)}
                      onDoubleClick={() => onQuickCreateSlot(cell.dateKey, 9, false)}
                      className={toneCn(
                        "flex min-w-0 flex-col gap-1 p-1.5 outline-none focus-visible:ring-2 focus-visible:ring-[var(--tone-ring)] focus-visible:ring-inset",
                        !cell.inCurrentMonth &&
                          "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]",
                      )}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          onClick={() => onQuickCreateSlot(cell.dateKey, 9, false)}
                          className={toneCn(
                            "tone-focus tone-tabular inline-flex h-6 min-w-6 items-center justify-center rounded-[var(--tone-radius-pill)] px-1 text-[length:var(--tone-text-xs)] font-medium",
                            cell.isToday
                              ? "bg-[var(--tone-accent-solid)] font-semibold text-[var(--tone-ink-on-accent)]"
                              : cell.inCurrentMonth
                                ? "text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
                                : "text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)]",
                          )}
                        >
                          {cell.dayOfMonth}
                        </button>
                      </div>

                      {/* Reserve vertical space for packed multi-day / all-day bars */}
                      {packed.laneCount > 0 && (
                        <div style={{ height: `${packed.laneCount * 24}px` }} aria-hidden="true" />
                      )}

                      <div className="flex min-w-0 flex-col gap-0.5">
                        {visibleTimed.map((occ) => {
                          const color = getCalendarColorStyle(occ.color_token);
                          return (
                            <button
                              key={occ.occurrence_id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectOccurrence(occ);
                              }}
                              className={toneCn(
                                "tone-focus flex w-full min-w-0 items-center gap-1 rounded-[var(--tone-radius-sm)] border px-1.5 py-0.5 text-left text-[length:var(--tone-text-xs)] leading-tight hover:bg-[var(--tone-bg-hover)]",
                                color.chipClass,
                              )}
                            >
                              <span
                                aria-hidden="true"
                                className={toneCn(
                                  "h-1.5 w-1.5 shrink-0 rounded-full",
                                  color.swatchClass,
                                )}
                              />
                              <span className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]">
                                {formatTimeInTz(occ.start_utc, displayTz, locale)}
                              </span>
                              <span className="min-w-0 flex-1 truncate font-medium">
                                {occ.title}
                              </span>
                              {occ.trust_level === "untrusted_external" && (
                                <AlertTriangle
                                  size={11}
                                  strokeWidth={TONE_ICON_STROKE}
                                  className="shrink-0 text-[var(--tone-warning)]"
                                />
                              )}
                            </button>
                          );
                        })}

                        {hiddenCount > 0 && (
                          <TonePopover
                            locale={toneLocale}
                            title={t("calendar.morePopoverTitle", {
                              date: formatDateLabel(cell.dateKey, locale),
                            })}
                            trigger={
                              <button
                                type="button"
                                className="tone-focus tone-tabular w-full rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-left text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                              >
                                {t("calendar.moreCount", { count: hiddenCount })}
                              </button>
                            }
                          >
                            <div className="flex max-h-[260px] w-[240px] flex-col gap-1 overflow-y-auto">
                              {allEventsOnDay.map((occ) => {
                                const color = getCalendarColorStyle(occ.color_token);
                                return (
                                  <button
                                    key={occ.occurrence_id}
                                    type="button"
                                    onClick={() => onSelectOccurrence(occ)}
                                    className={toneCn(
                                      "tone-focus flex w-full items-center gap-1.5 rounded-[var(--tone-radius-sm)] border px-2 py-1 text-left text-[length:var(--tone-text-xs)]",
                                      color.chipClass,
                                    )}
                                  >
                                    <span
                                      className={toneCn(
                                        "h-2 w-2 shrink-0 rounded-full",
                                        color.swatchClass,
                                      )}
                                    />
                                    <span className="min-w-0 flex-1 truncate font-medium">
                                      {occ.title}
                                    </span>
                                    <span className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]">
                                      {occ.is_all_day
                                        ? t("calendar.allDay")
                                        : formatTimeInTz(occ.start_utc, displayTz, locale)}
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
              </div>

              {/* Multi-day & all-day packed horizontal overlay bars */}
              {packed.visibleBars.length > 0 && (
                <div
                  className="pointer-events-none absolute inset-x-0 top-8 grid grid-cols-7 gap-y-0.5 px-1"
                  style={{ gridAutoRows: "22px" }}
                >
                  {packed.visibleBars.map((bar) => {
                    const color = getCalendarColorStyle(bar.occurrence.color_token);
                    return (
                      <button
                        key={`${bar.occurrence.occurrence_id}-${bar.startCol}-${bar.lane}`}
                        type="button"
                        onClick={() => onSelectOccurrence(bar.occurrence)}
                        style={{
                          gridColumn: `${bar.startCol + 1} / span ${bar.span}`,
                          gridRow: `${bar.lane + 1}`,
                        }}
                        className={toneCn(
                          "tone-focus pointer-events-auto mx-0.5 flex min-w-0 items-center gap-1 truncate rounded-[var(--tone-radius-sm)] border px-1.5 text-left text-[length:var(--tone-text-xs)] font-medium",
                          color.barClass,
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={toneCn("h-1.5 w-1.5 shrink-0 rounded-full", color.swatchClass)}
                        />
                        <span className="min-w-0 flex-1 truncate">{bar.occurrence.title}</span>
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
  );
}

export interface CalendarTimeGridProps extends CalendarGridCommonProps {
  mode: "week" | "day";
  tzShortLabel: string;
}

export function CalendarTimeGrid({
  mode,
  occurrences,
  anchorDateKey,
  todayDateKey,
  displayTz,
  tzShortLabel,
  onSelectOccurrence,
  onQuickCreateSlot,
}: CalendarTimeGridProps) {
  const { locale, toneLocale, t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const dayKeys = useMemo(
    () => (mode === "week" ? buildWeekDates(anchorDateKey, 1) : [anchorDateKey]),
    [anchorDateKey, mode],
  );

  const allDayOrMulti = useMemo(
    () => occurrences.filter((occ) => isAllDayOrMultiDay(occ, displayTz)),
    [displayTz, occurrences],
  );

  const packedAllDay = useMemo(
    () => packAllDayBars(allDayOrMulti, dayKeys, displayTz, 3),
    [allDayOrMulti, dayKeys, displayTz],
  );

  const positionedByDay = useMemo(
    () => dayKeys.map((dk) => layoutTimedEventsForDay(occurrences, dk, displayTz)),
    [dayKeys, displayTz, occurrences],
  );

  const [nowMinutes, setNowMinutes] = useState(() => getTimeMinutesInTz(new Date(), displayTz));
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMinutes(getTimeMinutesInTz(new Date(), displayTz));
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [displayTz]);
  const nowTopPct = (nowMinutes / 1440) * 100;

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = 8 * HOUR_HEIGHT_PX - 16;
    }
  }, [mode]);

  const colCount = dayKeys.length;
  const gridTemplateColumns = `64px repeat(${colCount}, minmax(0, 1fr))`;

  return (
    <div
      role="grid"
      aria-label={t("calendar.ariaGridLabel")}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--tone-bg-surface)]"
    >
      {/* Sticky Day Header Row */}
      <div
        role="row"
        style={{ gridTemplateColumns }}
        className="grid shrink-0 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]"
      >
        <div
          role="columnheader"
          className="flex items-center justify-center border-r border-[var(--tone-border)] px-1 py-2 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]"
          title={tzShortLabel}
        >
          <span className="truncate">{displayTz.split("/").pop() ?? displayTz}</span>
        </div>
        {dayKeys.map((dk) => {
          const isToday = dk === todayDateKey;
          const dayNum = Number.parseInt(dk.slice(8, 10), 10);
          return (
            <div
              key={dk}
              role="columnheader"
              className="flex flex-col items-center justify-center border-r border-[var(--tone-border)] py-2 last:border-r-0"
            >
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {formatWeekdayShort(dk, locale)}
              </span>
              <span
                className={toneCn(
                  "tone-tabular mt-0.5 inline-flex h-7 min-w-7 items-center justify-center rounded-[var(--tone-radius-pill)] px-1.5 text-[length:var(--tone-text-sm)] font-semibold",
                  isToday
                    ? "bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)]"
                    : "text-[var(--tone-ink)]",
                )}
              >
                {dayNum}
              </span>
            </div>
          );
        })}
      </div>

      {/* Sticky All-Day / Multi-Day Strip */}
      <div
        role="row"
        style={{ gridTemplateColumns }}
        className="grid shrink-0 border-b border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
      >
        <div className="flex items-center justify-center border-r border-[var(--tone-border)] px-1 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          {t("calendar.allDay")}
        </div>
        <div style={{ gridColumn: `2 / span ${colCount}` }} className="relative min-h-[32px] py-1">
          {packedAllDay.visibleBars.length > 0 ? (
            <div
              style={{
                gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))`,
                gridAutoRows: "24px",
              }}
              className="grid gap-y-1 px-1"
            >
              {packedAllDay.visibleBars.map((bar) => {
                const color = getCalendarColorStyle(bar.occurrence.color_token);
                return (
                  <button
                    key={`${bar.occurrence.occurrence_id}-${bar.startCol}-${bar.lane}`}
                    type="button"
                    onClick={() => onSelectOccurrence(bar.occurrence)}
                    style={{
                      gridColumn: `${bar.startCol + 1} / span ${bar.span}`,
                      gridRow: `${bar.lane + 1}`,
                    }}
                    className={toneCn(
                      "tone-focus mx-0.5 flex min-w-0 items-center gap-1.5 truncate rounded-[var(--tone-radius-sm)] border px-2 text-left text-[length:var(--tone-text-xs)] font-medium",
                      color.barClass,
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={toneCn("h-1.5 w-1.5 shrink-0 rounded-full", color.swatchClass)}
                    />
                    <span className="min-w-0 flex-1 truncate">{bar.occurrence.title}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div
              style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
              className="grid h-full"
            >
              {dayKeys.map((dk) => (
                <button
                  key={dk}
                  type="button"
                  aria-label={`${t("calendar.newEvent")} ${dk}`}
                  onClick={() => onQuickCreateSlot(dk, undefined, true)}
                  className="tone-focus h-6 w-full border-r border-[var(--tone-border-subtle)] last:border-r-0 hover:bg-[var(--tone-bg-hover)]"
                />
              ))}
            </div>
          )}

          {packedAllDay.overflowByCol.some((n) => n > 0) && (
            <div
              style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
              className="mt-1 grid px-1"
            >
              {packedAllDay.overflowByCol.map((overflow, idx) => (
                <div key={dayKeys[idx]} className="px-1">
                  {overflow > 0 && (
                    <TonePopover
                      locale={toneLocale}
                      title={t("calendar.morePopoverTitle", {
                        date: formatDateLabel(dayKeys[idx], locale),
                      })}
                      trigger={
                        <button
                          type="button"
                          className="tone-focus tone-tabular rounded-[var(--tone-radius-sm)] text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                        >
                          {t("calendar.moreCount", { count: overflow })}
                        </button>
                      }
                    >
                      <div className="flex w-[220px] flex-col gap-1">
                        {packedAllDay.barsByCol[idx].map((occ) => (
                          <button
                            key={occ.occurrence_id}
                            type="button"
                            onClick={() => onSelectOccurrence(occ)}
                            className="tone-focus truncate rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] px-2 py-1 text-left text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
                          >
                            {occ.title}
                          </button>
                        ))}
                      </div>
                    </TonePopover>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Scrollable 24-Hour Time Grid */}
      <div ref={scrollRef} className="tone-scrollbar min-h-0 flex-1 overflow-y-auto">
        <div
          style={{ gridTemplateColumns, height: `${24 * HOUR_HEIGHT_PX}px` }}
          className="relative grid"
        >
          {/* Left Time Gutter */}
          <div className="relative border-r border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
            {HOURS.map((hour) => (
              <div
                key={hour}
                style={{ height: `${HOUR_HEIGHT_PX}px` }}
                className="relative pr-2 text-right"
              >
                {hour > 0 && (
                  <span className="tone-tabular -top-2.5 right-2 absolute text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {`${String(hour).padStart(2, "0")}:00`}
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Day Columns */}
          {dayKeys.map((dk, dIdx) => {
            const events = positionedByDay[dIdx] ?? [];
            const isToday = dk === todayDateKey;

            return (
              <div
                key={dk}
                role="gridcell"
                aria-label={formatDateLabel(dk, locale)}
                className="relative border-r border-[var(--tone-border)] last:border-r-0"
              >
                {/* Hour Slot Background Buttons */}
                {HOURS.map((hour) => (
                  <button
                    key={hour}
                    type="button"
                    aria-label={`${dk} ${String(hour).padStart(2, "0")}:00`}
                    onClick={() => onQuickCreateSlot(dk, hour, false)}
                    style={{ height: `${HOUR_HEIGHT_PX}px` }}
                    className="tone-focus block w-full border-b border-[var(--tone-border-subtle)] hover:bg-[var(--tone-bg-hover)]"
                  />
                ))}

                {/* Current Time Indicator Line */}
                {isToday && (
                  <div
                    aria-hidden="true"
                    style={{ top: `${nowTopPct}%` }}
                    className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
                  >
                    <span className="-ml-1 h-2 w-2 rounded-full bg-[var(--tone-danger-solid)]" />
                    <span className="h-[2px] flex-1 bg-[var(--tone-danger-solid)]" />
                  </div>
                )}

                {/* Sweep-line Positioned Timed Events */}
                {events.map((item) => {
                  const color = getCalendarColorStyle(item.occurrence.color_token);
                  return (
                    <button
                      key={item.occurrence.occurrence_id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectOccurrence(item.occurrence);
                      }}
                      style={{
                        top: `${item.topPct}%`,
                        height: `${item.heightPct}%`,
                        left: `calc(${item.leftPct}% + 2px)`,
                        width: `calc(${item.widthPct}% - 4px)`,
                      }}
                      className={toneCn(
                        "tone-focus absolute z-20 flex flex-col overflow-hidden rounded-[var(--tone-radius-sm)] border px-2 py-1 text-left shadow-xs hover:z-30",
                        color.barClass,
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-1">
                        <span
                          aria-hidden="true"
                          className={toneCn("h-1.5 w-1.5 shrink-0 rounded-full", color.swatchClass)}
                        />
                        <span className="min-w-0 flex-1 truncate text-[length:var(--tone-text-xs)] font-semibold">
                          {item.occurrence.title}
                        </span>
                        {item.occurrence.is_recurring && (
                          <Repeat
                            size={11}
                            strokeWidth={TONE_ICON_STROKE}
                            className="shrink-0 text-[var(--tone-ink-muted)]"
                          />
                        )}
                        {item.occurrence.trust_level === "untrusted_external" && (
                          <AlertTriangle
                            size={11}
                            strokeWidth={TONE_ICON_STROKE}
                            className="shrink-0 text-[var(--tone-warning)]"
                          />
                        )}
                      </div>
                      <span className="tone-tabular truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {formatTimeInTz(item.occurrence.start_utc, displayTz, locale)} –{" "}
                        {formatTimeInTz(item.occurrence.end_utc, displayTz, locale)}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function CalendarAgendaView({
  occurrences,
  anchorDateKey,
  todayDateKey,
  displayTz,
  onSelectOccurrence,
  onQuickCreateSlot,
}: Pick<
  CalendarGridCommonProps,
  | "occurrences"
  | "anchorDateKey"
  | "todayDateKey"
  | "displayTz"
  | "onSelectOccurrence"
  | "onQuickCreateSlot"
>) {
  const { locale, t } = useI18n();
  const groups = useMemo(
    () =>
      groupOccurrencesByDate(
        occurrences,
        displayTz,
        anchorDateKey,
        addDaysToDateKey(anchorDateKey, 30),
      ),
    [anchorDateKey, displayTz, occurrences],
  );

  if (groups.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <ToneEmptyState
          title={t("calendar.noEvents")}
          description={t("calendar.noEventsHint")}
          action={
            <ToneButton
              variant="primary"
              size="sm"
              onClick={() => onQuickCreateSlot(anchorDateKey, 9, false)}
            >
              {t("calendar.newEvent")}
            </ToneButton>
          }
        />
      </div>
    );
  }

  return (
    <div className="tone-scrollbar min-h-0 flex-1 overflow-y-auto bg-[var(--tone-bg-surface)] p-4">
      <div className="mx-auto flex max-w-[820px] flex-col gap-5">
        {groups.map((group) => {
          const isToday = group.dateKey === todayDateKey;
          return (
            <section key={group.dateKey} aria-label={formatDateLabel(group.dateKey, locale)}>
              <div className="mb-2 flex items-center gap-2 border-b border-[var(--tone-border)] pb-1.5">
                <h3 className="tone-tabular text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {formatDateLabel(group.dateKey, locale)}
                </h3>
                {isToday && <ToneBadge tone="accent">{t("calendar.today")}</ToneBadge>}
              </div>

              <div className="flex flex-col gap-2">
                {group.occurrences.map((occ) => {
                  const color = getCalendarColorStyle(occ.color_token);
                  return (
                    <button
                      key={`${group.dateKey}-${occ.occurrence_id}`}
                      type="button"
                      onClick={() => onSelectOccurrence(occ)}
                      className="tone-focus flex w-full items-start gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3 text-left hover:bg-[var(--tone-bg-hover)]"
                    >
                      <span
                        aria-hidden="true"
                        className={toneCn(
                          "mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full",
                          color.swatchClass,
                        )}
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                            {occ.title}
                          </span>
                          {occ.is_recurring && (
                            <ToneBadge
                              tone="neutral"
                              icon={<Repeat size={11} strokeWidth={TONE_ICON_STROKE} />}
                            >
                              {t("calendar.detail.recurringBadge")}
                            </ToneBadge>
                          )}
                          {occ.trust_level === "untrusted_external" && (
                            <ToneBadge tone="warning">
                              {t("calendar.detail.untrustedBadge")}
                            </ToneBadge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          <span className="tone-tabular inline-flex items-center gap-1">
                            <Clock size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                            {occ.is_all_day
                              ? t("calendar.allDay")
                              : `${formatTimeInTz(occ.start_utc, displayTz, locale)} – ${formatTimeInTz(occ.end_utc, displayTz, locale)}`}
                          </span>
                          {occ.calendar_name && <span>{occ.calendar_name}</span>}
                          {occ.location && (
                            <span className="inline-flex items-center gap-1 truncate">
                              <MapPin
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              <span className="truncate">{occ.location}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
