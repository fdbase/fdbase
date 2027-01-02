import { type CSSProperties } from 'react';
import { Plus, Repeat } from 'lucide-react';
import type {
  CalendarEventOccurrence,
  CalendarId,
  CalendarSummary,
} from '../../api/types';
import { Popover } from '../../primitives';
import {
  WEEKDAY_LABELS,
  formatDayHeading,
  formatTimeShort,
  occurrenceKey,
  resolveCalendarColorVar,
  toDateKey,
} from './calendarHelpers';
import { getDateObjLunarBadge } from './calendarLunar';

export interface CalendarMonthGridProps {
  gridDays: readonly Date[];
  anchorDate: Date;
  todayKey: string;
  occurrencesByDay: ReadonlyMap<string, CalendarEventOccurrence[]>;
  conflictingOccurrenceKeys: ReadonlySet<string>;
  calendarsById: ReadonlyMap<CalendarId, CalendarSummary>;
  showLunar?: boolean;
  onCreateEvent: (day: Date) => void;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
}

const MAX_VISIBLE_PILLS = 3;

export function CalendarMonthGrid({
  gridDays,
  anchorDate,
  todayKey,
  occurrencesByDay,
  conflictingOccurrenceKeys,
  calendarsById,
  showLunar = true,
  onCreateEvent,
  onSelectOccurrence,
}: CalendarMonthGridProps) {
  return (
    <div className="cal-month-wrap">
      <div className="cal-weekday-row">
        {WEEKDAY_LABELS.map((label) => (
          <div key={label} className="cal-weekday-cell">
            {label}
          </div>
        ))}
      </div>
      <div className="cal-month-grid">
        {gridDays.map((day) => {
          const key = toDateKey(day);
          const isToday = key === todayKey;
          const isOutside = day.getMonth() !== anchorDate.getMonth();
          const dayEvents = occurrencesByDay.get(key) ?? [];
          const visibleEvents = dayEvents.slice(0, MAX_VISIBLE_PILLS);
          const overflowCount = dayEvents.length - visibleEvents.length;
          const lunarBadge = showLunar ? getDateObjLunarBadge(day) : null;

          return (
            <div
              key={key}
              className={`cal-day-cell${isToday ? ' is-today' : ''}${isOutside ? ' is-outside' : ''}`}
              onClick={() => onCreateEvent(day)}
            >
              <div className="cal-day-header">
                <span className="cal-day-num tabular-nums">
                  {day.getDate()}
                </span>
                {lunarBadge ? (
                  <span
                    className={`cal-day-lunar${lunarBadge.kind === 'festival' || lunarBadge.kind === 'term' ? ' is-accent' : ''}`}
                  >
                    {lunarBadge.label}
                  </span>
                ) : null}
              </div>
              <div className="cal-day-events">
                {visibleEvents.map((occ) => {
                  const occKey = occurrenceKey(occ);
                  const isConflict = conflictingOccurrenceKeys.has(occKey);
                  const isTransparent = occ.transparency === 'transparent';
                  const swatch = resolveCalendarColorVar(
                    calendarsById.get(occ.calendar_id)?.color,
                  );

                  return (
                    <button
                      key={`${occKey}-${key}`}
                      type="button"
                      className={`cal-event-pill${isConflict ? ' is-conflict' : ''}${occ.status === 'cancelled' ? ' is-cancelled' : ''}${isTransparent ? ' is-transparent' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectOccurrence(occ);
                      }}
                    >
                      <span
                        className="cal-event-dot"
                        aria-hidden="true"
                        style={{ '--cal-swatch': swatch } as CSSProperties}
                      />
                      {!occ.all_day ? (
                        <span className="cal-event-pill-time tabular-nums">
                          {formatTimeShort(occ.starts_at)}
                        </span>
                      ) : null}
                      <span className="cal-event-pill-title">{occ.title}</span>
                      {occ.is_recurring ? (
                        <Repeat size={11} strokeWidth={1.75} />
                      ) : null}
                    </button>
                  );
                })}

                {overflowCount > 0 ? (
                  <Popover.Root>
                    <Popover.Trigger
                      className="cal-day-more tabular-nums"
                      aria-label={`查看 ${key} 全部 ${dayEvents.length} 项日程`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      +{overflowCount} 项
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Positioner
                        className="cal-popover-positioner"
                        side="bottom"
                        align="start"
                        sideOffset={6}
                      >
                        <Popover.Popup
                          className="cal-day-popover"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="cal-day-popover-header">
                            <span className="cal-day-popover-title">
                              {formatDayHeading(day)}
                            </span>
                            <button
                              type="button"
                              className="cal-day-popover-add"
                              aria-label={`在 ${key} 新建日程`}
                              onClick={() => onCreateEvent(day)}
                            >
                              <Plus size={13} strokeWidth={2} />
                              <span>新建</span>
                            </button>
                          </div>
                          <div className="cal-day-popover-list">
                            {dayEvents.map((occ) => {
                              const occKey = occurrenceKey(occ);
                              const isConflict =
                                conflictingOccurrenceKeys.has(occKey);
                              const isTransparent =
                                occ.transparency === 'transparent';
                              const swatch = resolveCalendarColorVar(
                                calendarsById.get(occ.calendar_id)?.color,
                              );
                              return (
                                <button
                                  key={`pop-${occKey}-${key}`}
                                  type="button"
                                  className={`cal-event-pill${isConflict ? ' is-conflict' : ''}${occ.status === 'cancelled' ? ' is-cancelled' : ''}${isTransparent ? ' is-transparent' : ''}`}
                                  onClick={() => onSelectOccurrence(occ)}
                                >
                                  <span
                                    className="cal-event-dot"
                                    aria-hidden="true"
                                    style={
                                      { '--cal-swatch': swatch } as CSSProperties
                                    }
                                  />
                                  <span className="cal-event-pill-time tabular-nums">
                                    {occ.all_day
                                      ? '全天'
                                      : formatTimeShort(occ.starts_at)}
                                  </span>
                                  <span className="cal-event-pill-title">
                                    {occ.title}
                                  </span>
                                  {occ.is_recurring ? (
                                    <Repeat size={11} strokeWidth={1.75} />
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </Popover.Popup>
                      </Popover.Positioner>
                    </Popover.Portal>
                  </Popover.Root>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
