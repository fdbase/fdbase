import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Repeat } from 'lucide-react';
import type {
  CalendarEventOccurrence,
  CalendarId,
  CalendarSummary,
} from '../../api/types';
import {
  WEEKDAY_LABELS,
  formatTimeShort,
  layoutDayTimedOccurrences,
  occurrenceKey,
  pad2,
  resolveCalendarColorVar,
  toDateKey,
} from './calendarHelpers';

export interface CalendarWeekTimelineProps {
  gridDays: readonly Date[];
  todayKey: string;
  occurrencesByDay: ReadonlyMap<string, CalendarEventOccurrence[]>;
  conflictingOccurrenceKeys: ReadonlySet<string>;
  calendarsById: ReadonlyMap<CalendarId, CalendarSummary>;
  onCreateEvent: (day: Date, hour?: number) => void;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
}

const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const HOUR_HEIGHT_PX = 48;
const DEFAULT_SCROLL_HOUR = 8;

export function CalendarWeekTimeline({
  gridDays,
  todayKey,
  occurrencesByDay,
  conflictingOccurrenceKeys,
  calendarsById,
  onCreateEvent,
  onSelectOccurrence,
}: CalendarWeekTimelineProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [nowMinutes, setNowMinutes] = useState<number>(() => {
    const now = new Date();
    return now.getHours() * 60 + now.getMinutes();
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = DEFAULT_SCROLL_HOUR * HOUR_HEIGHT_PX;
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = new Date();
      setNowMinutes(now.getHours() * 60 + now.getMinutes());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const dayColumns = useMemo(
    () =>
      gridDays.map((day, idx) => {
        const key = toDateKey(day);
        const dayEvents = occurrencesByDay.get(key) ?? [];
        const allDayEvents = dayEvents.filter((occ) => occ.all_day);
        const positioned = layoutDayTimedOccurrences(dayEvents, day);
        return {
          day,
          key,
          weekdayLabel: WEEKDAY_LABELS[idx] ?? '',
          isToday: key === todayKey,
          allDayEvents,
          positioned,
        };
      }),
    [gridDays, occurrencesByDay, todayKey],
  );

  const hasAnyAllDay = useMemo(
    () => dayColumns.some((col) => col.allDayEvents.length > 0),
    [dayColumns],
  );

  const nowTopPx = (nowMinutes / 60) * HOUR_HEIGHT_PX;

  return (
    <div className="cal-week-grid">
      <div className="cal-timeline-header-row">
        <div className="cal-timeline-gutter-head">全天</div>
        {dayColumns.map((col) => (
          <div
            key={col.key}
            className={`cal-timeline-day-head${col.isToday ? ' is-today' : ''}`}
          >
            <span className="cal-week-col-day">{col.weekdayLabel}</span>
            <button
              type="button"
              className={`cal-day-num tabular-nums${col.isToday ? ' is-today-badge' : ''}`}
              aria-label={`在 ${col.key} 新建日程`}
              onClick={() => onCreateEvent(col.day)}
            >
              {col.day.getDate()}
            </button>
          </div>
        ))}
      </div>

      {hasAnyAllDay ? (
        <div className="cal-timeline-allday-row">
          <div className="cal-timeline-gutter-allday">全天</div>
          {dayColumns.map((col) => (
            <div key={`ad-${col.key}`} className="cal-timeline-allday-cell">
              {col.allDayEvents.map((occ) => {
                const occKey = occurrenceKey(occ);
                const isConflict = conflictingOccurrenceKeys.has(occKey);
                const isTransparent = occ.transparency === 'transparent';
                const swatch = resolveCalendarColorVar(
                  calendarsById.get(occ.calendar_id)?.color,
                );
                return (
                  <button
                    key={`ad-${occKey}-${col.key}`}
                    type="button"
                    className={`cal-event-pill${isConflict ? ' is-conflict' : ''}${occ.status === 'cancelled' ? ' is-cancelled' : ''}${isTransparent ? ' is-transparent' : ''}`}
                    onClick={() => onSelectOccurrence(occ)}
                  >
                    <span
                      className="cal-event-dot"
                      aria-hidden="true"
                      style={{ '--cal-swatch': swatch } as CSSProperties}
                    />
                    <span className="cal-event-pill-title">{occ.title}</span>
                    {occ.is_recurring ? (
                      <Repeat size={11} strokeWidth={1.75} />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      ) : null}

      <div ref={scrollRef} className="cal-timeline-scroll">
        <div
          className="cal-timeline-canvas"
          style={
            {
              '--cal-hour-height': `${HOUR_HEIGHT_PX}px`,
            } as CSSProperties
          }
        >
          <div className="cal-timeline-hours">
            {HOURS.map((hour) => (
              <div key={hour} className="cal-timeline-hour-label tabular-nums">
                {`${pad2(hour)}:00`}
              </div>
            ))}
          </div>

          <div className="cal-timeline-cols">
            {dayColumns.map((col) => (
              <div
                key={`col-${col.key}`}
                className={`cal-timeline-day-col${col.isToday ? ' is-today' : ''}`}
              >
                {HOURS.map((hour) => (
                  <button
                    key={hour}
                    type="button"
                    className="cal-timeline-slot"
                    aria-label={`在 ${col.key} ${pad2(hour)}:00 新建日程`}
                    onClick={() => onCreateEvent(col.day, hour)}
                  />
                ))}

                {col.isToday ? (
                  <div
                    className="cal-timeline-now-line"
                    style={{ top: `${nowTopPx}px` }}
                    aria-hidden="true"
                  >
                    <span className="cal-timeline-now-dot" />
                  </div>
                ) : null}

                {col.positioned.map((item) => {
                  const occ = item.occurrence;
                  const occKey = occurrenceKey(occ);
                  const isConflict = conflictingOccurrenceKeys.has(occKey);
                  const isTransparent = occ.transparency === 'transparent';
                  const swatch = resolveCalendarColorVar(
                    calendarsById.get(occ.calendar_id)?.color,
                  );
                  const topPx = (item.startMinutes / 60) * HOUR_HEIGHT_PX;
                  const heightPx = Math.max(
                    22,
                    (item.durationMinutes / 60) * HOUR_HEIGHT_PX - 2,
                  );
                  const widthPct = 100 / item.totalColumns;
                  const leftPct = item.column * widthPct;

                  return (
                    <button
                      key={`wk-${occKey}-${col.key}`}
                      type="button"
                      className={`cal-timeline-event${isConflict ? ' is-conflict' : ''}${occ.status === 'cancelled' ? ' is-cancelled' : ''}${isTransparent ? ' is-transparent' : ''}`}
                      style={
                        {
                          top: `${topPx}px`,
                          height: `${heightPx}px`,
                          left: `calc(${leftPct}% + 2px)`,
                          width: `calc(${widthPct}% - 4px)`,
                          '--cal-swatch': swatch,
                        } as CSSProperties
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectOccurrence(occ);
                      }}
                    >
                      <div className="cal-timeline-event-head">
                        <span className="cal-timeline-event-time tabular-nums">
                          {formatTimeShort(occ.starts_at)} –{' '}
                          {formatTimeShort(occ.ends_at)}
                        </span>
                        {occ.is_recurring ? (
                          <Repeat size={11} strokeWidth={1.75} />
                        ) : null}
                      </div>
                      <span className="cal-timeline-event-title">
                        {occ.title}
                      </span>
                      {item.durationMinutes >= 45 && occ.location ? (
                        <span className="cal-timeline-event-loc">
                          {occ.location}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
