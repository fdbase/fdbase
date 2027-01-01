import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { CalendarDays, MapPin, Plus, Repeat } from 'lucide-react';
import type {
  CalendarEventOccurrence,
  CalendarId,
  CalendarSummary,
} from '../../api/types';
import {
  addDaysLocal,
  formatDayHeading,
  formatTimeShort,
  layoutDayTimedOccurrences,
  occurrenceKey,
  pad2,
  resolveCalendarColorVar,
  toDateKey,
} from './calendarHelpers';

export interface CalendarDayAgendaProps {
  mode: 'day' | 'agenda';
  anchorDate: Date;
  todayKey: string;
  occurrencesByDay: ReadonlyMap<string, CalendarEventOccurrence[]>;
  conflictingOccurrenceKeys: ReadonlySet<string>;
  calendarsById: ReadonlyMap<CalendarId, CalendarSummary>;
  onCreateEvent: (day: Date, hour?: number) => void;
  onSelectOccurrence: (occ: CalendarEventOccurrence) => void;
}

const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const HOUR_HEIGHT_PX = 52;
const DEFAULT_SCROLL_HOUR = 8;

export function CalendarDayAgenda({
  mode,
  anchorDate,
  todayKey,
  occurrencesByDay,
  conflictingOccurrenceKeys,
  calendarsById,
  onCreateEvent,
  onSelectOccurrence,
}: CalendarDayAgendaProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [nowMinutes, setNowMinutes] = useState<number>(() => {
    const now = new Date();
    return now.getHours() * 60 + now.getMinutes();
  });

  useEffect(() => {
    if (mode === 'day' && scrollRef.current) {
      scrollRef.current.scrollTop = DEFAULT_SCROLL_HOUR * HOUR_HEIGHT_PX;
    }
  }, [mode]);

  useEffect(() => {
    if (mode !== 'day') return;
    const timer = window.setInterval(() => {
      const now = new Date();
      setNowMinutes(now.getHours() * 60 + now.getMinutes());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [mode]);

  const agendaGroups = useMemo(() => {
    if (mode !== 'agenda') return [];
    const base = new Date(
      anchorDate.getFullYear(),
      anchorDate.getMonth(),
      anchorDate.getDate(),
    );
    const groups: Array<{
      day: Date;
      key: string;
      events: CalendarEventOccurrence[];
    }> = [];
    for (let i = 0; i < 30; i += 1) {
      const day = addDaysLocal(base, i);
      const key = toDateKey(day);
      const events = occurrencesByDay.get(key) ?? [];
      if (events.length > 0) {
        groups.push({ day, key, events });
      }
    }
    return groups;
  }, [anchorDate, mode, occurrencesByDay]);

  if (mode === 'agenda') {
    if (agendaGroups.length === 0) {
      return (
        <div className="cal-empty-state">
          <CalendarDays size={28} strokeWidth={1.5} />
          <p className="cal-empty-title">未来 30 天暂无日程</p>
          <p className="cal-empty-desc">
            点击下方按钮快速安排日程，或切换到其他日期范围查看。
          </p>
          <button
            type="button"
            className="cal-btn-primary"
            onClick={() => onCreateEvent(anchorDate)}
          >
            <Plus size={14} strokeWidth={2} />
            <span>新建日程</span>
          </button>
        </div>
      );
    }

    return (
      <div className="cal-agenda-list">
        {agendaGroups.map((group) => {
          const isToday = group.key === todayKey;
          return (
            <section
              key={group.key}
              className={`cal-agenda-group${isToday ? ' is-today' : ''}`}
            >
              <div className="cal-agenda-group-head">
                <div className="cal-agenda-group-title-wrap">
                  <span className="cal-agenda-group-date">
                    {formatDayHeading(group.day)}
                  </span>
                  {isToday ? (
                    <span className="cal-agenda-today-tag">今天</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="cal-agenda-add-btn"
                  aria-label={`在 ${group.key} 新建日程`}
                  onClick={() => onCreateEvent(group.day)}
                >
                  <Plus size={13} strokeWidth={1.75} />
                </button>
              </div>
              <div className="cal-agenda-items">
                {group.events.map((occ) => {
                  const occKey = occurrenceKey(occ);
                  const isConflict = conflictingOccurrenceKeys.has(occKey);
                  const isTransparent = occ.transparency === 'transparent';
                  const cal = calendarsById.get(occ.calendar_id);
                  const swatch = resolveCalendarColorVar(cal?.color);

                  return (
                    <button
                      key={`ag-${occKey}-${group.key}`}
                      type="button"
                      className={`cal-agenda-row${isConflict ? ' is-conflict' : ''}${occ.status === 'cancelled' ? ' is-cancelled' : ''}${isTransparent ? ' is-transparent' : ''}`}
                      onClick={() => onSelectOccurrence(occ)}
                    >
                      <span
                        className="cal-event-dot"
                        aria-hidden="true"
                        style={{ '--cal-swatch': swatch } as CSSProperties}
                      />
                      <span className="cal-agenda-time tabular-nums">
                        {occ.all_day
                          ? '全天'
                          : `${formatTimeShort(occ.starts_at)} – ${formatTimeShort(occ.ends_at)}`}
                      </span>
                      <div className="cal-agenda-main">
                        <span className="cal-agenda-title">{occ.title}</span>
                        <div className="cal-agenda-meta">
                          {cal ? <span>{cal.name}</span> : null}
                          {occ.location ? (
                            <span className="cal-agenda-loc">
                              <MapPin size={11} strokeWidth={1.75} />
                              <span>{occ.location}</span>
                            </span>
                          ) : null}
                          {isTransparent ? (
                            <span className="cal-agenda-tag">空闲</span>
                          ) : null}
                          {occ.is_recurring ? (
                            <span className="cal-agenda-tag">
                              <Repeat size={10} strokeWidth={1.75} />
                              <span>重复</span>
                            </span>
                          ) : null}
                          {isConflict ? (
                            <span className="cal-week-conflict-tag">
                              时间冲突
                            </span>
                          ) : null}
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
    );
  }

  // Single-Day Timeline View
  const dayKey = toDateKey(anchorDate);
  const isToday = dayKey === todayKey;
  const dayEvents = occurrencesByDay.get(dayKey) ?? [];
  const allDayEvents = dayEvents.filter((occ) => occ.all_day);
  const positioned = layoutDayTimedOccurrences(dayEvents, anchorDate);
  const nowTopPx = (nowMinutes / 60) * HOUR_HEIGHT_PX;

  return (
    <div className="cal-day-view">
      {allDayEvents.length > 0 ? (
        <div className="cal-day-allday-strip">
          <span className="cal-timeline-gutter-allday">全天</span>
          <div className="cal-day-allday-items">
            {allDayEvents.map((occ) => {
              const occKey = occurrenceKey(occ);
              const isConflict = conflictingOccurrenceKeys.has(occKey);
              const isTransparent = occ.transparency === 'transparent';
              const swatch = resolveCalendarColorVar(
                calendarsById.get(occ.calendar_id)?.color,
              );
              return (
                <button
                  key={`day-ad-${occKey}`}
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

          <div className="cal-timeline-cols cal-timeline-cols--single">
            <div
              className={`cal-timeline-day-col${isToday ? ' is-today' : ''}`}
            >
              {HOURS.map((hour) => (
                <button
                  key={hour}
                  type="button"
                  className="cal-timeline-slot"
                  aria-label={`在 ${dayKey} ${pad2(hour)}:00 新建日程`}
                  onClick={() => onCreateEvent(anchorDate, hour)}
                />
              ))}

              {isToday ? (
                <div
                  className="cal-timeline-now-line"
                  style={{ top: `${nowTopPx}px` }}
                  aria-hidden="true"
                >
                  <span className="cal-timeline-now-dot" />
                </div>
              ) : null}

              {positioned.map((item) => {
                const occ = item.occurrence;
                const occKey = occurrenceKey(occ);
                const isConflict = conflictingOccurrenceKeys.has(occKey);
                const isTransparent = occ.transparency === 'transparent';
                const cal = calendarsById.get(occ.calendar_id);
                const swatch = resolveCalendarColorVar(cal?.color);
                const topPx = (item.startMinutes / 60) * HOUR_HEIGHT_PX;
                const heightPx = Math.max(
                  26,
                  (item.durationMinutes / 60) * HOUR_HEIGHT_PX - 2,
                );
                const widthPct = 100 / item.totalColumns;
                const leftPct = item.column * widthPct;

                return (
                  <button
                    key={`day-${occKey}`}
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
                    {occ.location ? (
                      <span className="cal-timeline-event-loc">
                        {occ.location}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
