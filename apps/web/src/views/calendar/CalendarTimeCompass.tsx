import { useMemo, useState, type CSSProperties } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import type { CalendarId, CalendarSummary } from '../../api/types';
import { ActionTooltip } from '../../primitives';
import { CalendarClockDial } from './CalendarClockDial';
import {
  addDaysLocal,
  pad2,
  resolveCalendarColorVar,
  startOfWeekMonday,
  toDateKey,
  type CalendarViewMode,
} from './calendarDateHelpers';
import {
  buildYearMonthGrids,
  heatLevel,
  WEEKDAY_NARROW_ZH,
} from './calendarHorizonHelpers';

const HOURS_24 = Array.from({ length: 24 }, (_, idx) => idx);
const WEEK_HOUR_LABELS = ['00', '06', '12', '18', '23'] as const;

type CompassTab = 'year' | 'month' | 'week' | 'day';

export interface CalendarTimeCompassProps {
  anchorDate: Date;
  todayKey: string;
  viewMode: CalendarViewMode;
  calendars: readonly CalendarSummary[];
  dailyDensityMap: ReadonlyMap<string, number>;
  hourlyDensityMap: ReadonlyMap<string, number>;
  monthEventCount: number;
  todayEventCount: number;
  onSelectDate: (day: Date, nextMode?: CalendarViewMode) => void;
  onSelectMonth: (year: number, monthIndex: number) => void;
  onChangeViewMode: (mode: CalendarViewMode) => void;
  onToday: () => void;
  onToggleCalendarVisibility: (id: CalendarId) => void;
  onShowAllCalendars: () => void;
  onRetrySync: (id: CalendarId) => void;
  syncingCalendarIds?: ReadonlySet<CalendarId>;
}

export function CalendarTimeCompass({
  anchorDate,
  todayKey,
  viewMode,
  calendars,
  dailyDensityMap,
  hourlyDensityMap,
  monthEventCount,
  todayEventCount,
  onSelectDate,
  onSelectMonth,
  onChangeViewMode,
  onToday,
  onToggleCalendarVisibility,
  onShowAllCalendars,
  onRetrySync,
  syncingCalendarIds,
}: CalendarTimeCompassProps) {
  const [hoveredTip, setHoveredTip] = useState<string | null>(null);
  const activeTab: CompassTab = viewMode === 'agenda' ? 'month' : viewMode;
  const selectedKey = toDateKey(anchorDate);
  const currentYear = anchorDate.getFullYear();

  const yearMonths = useMemo(
    () => buildYearMonthGrids(currentYear, todayKey),
    [currentYear, todayKey],
  );

  const monthCells = useMemo(() => {
    const first = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1);
    const start = startOfWeekMonday(first);
    return Array.from({ length: 42 }, (_, idx) => {
      const date = addDaysLocal(start, idx);
      return {
        date,
        key: toDateKey(date),
        inMonth: date.getMonth() === anchorDate.getMonth(),
        isToday: toDateKey(date) === todayKey,
      };
    });
  }, [anchorDate, todayKey]);

  const weekDays = useMemo(() => {
    const start = startOfWeekMonday(anchorDate);
    return Array.from({ length: 7 }, (_, idx) => {
      const date = addDaysLocal(start, idx);
      return {
        date,
        key: toDateKey(date),
        weekdayIndex: idx,
        isToday: toDateKey(date) === todayKey,
      };
    });
  }, [anchorDate, todayKey]);

  const summaryCaption = `本月 ${monthEventCount} 项 · 今日 ${todayEventCount} 项`;

  return (
    <aside className="cal-compass" aria-label="时间罗盘">
      <div className="cal-compass-block">
        <div className="cal-compass-tabs" role="tablist" aria-label="日历视图">
          {(
            [
              ['year', '年'],
              ['month', '月'],
              ['week', '周'],
              ['day', '日'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              className={`cal-compass-tab${activeTab === id ? ' is-active' : ''}`}
              onClick={() => onChangeViewMode(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="cal-compass-canvas">
          <div key={activeTab} className="cal-horizon-stage">
            {activeTab === 'year' ? (
              <div className="cal-compass-year-grid">
                {yearMonths.map((month) => {
                  const isCurrentMonth = todayKey.startsWith(month.monthKey);
                  let monthTotal = 0;
                  for (const c of month.cells) {
                    if (c.dateKey) {
                      monthTotal += dailyDensityMap.get(c.dateKey) ?? 0;
                    }
                  }
                  return (
                    <button
                      key={month.monthKey}
                      type="button"
                      className="cal-compass-year-month"
                      onClick={() => onSelectMonth(currentYear, month.monthIndex)}
                      onMouseEnter={() =>
                        setHoveredTip(`${month.label} · ${monthTotal} 项日程`)
                      }
                      onMouseLeave={() => setHoveredTip(null)}
                    >
                      <div className="cal-compass-year-month-head">
                        <span
                          className={isCurrentMonth ? 'is-current' : undefined}
                        >
                          {month.label}
                        </span>
                        {monthTotal > 0 ? (
                          <span className="cal-compass-year-count tabular-nums">
                            {monthTotal}
                          </span>
                        ) : null}
                      </div>
                      <div className="cal-compass-year-dots">
                        {month.cells.map((cell) => {
                          if (cell.isPad) {
                            return <span key={cell.key} className="cal-micro-pad" />;
                          }
                          const count = cell.dateKey
                            ? (dailyDensityMap.get(cell.dateKey) ?? 0)
                            : 0;
                          return (
                            <span
                              key={cell.key}
                              data-heat={heatLevel(count)}
                              className={`cal-micro-dot${cell.isToday ? ' is-today' : ''}`}
                            />
                          );
                        })}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {activeTab === 'month' ? (
              <div className="cal-compass-month-wrap">
                <div className="cal-compass-month-weekdays">
                  {WEEKDAY_NARROW_ZH.map((w) => (
                    <span key={w}>{w}</span>
                  ))}
                </div>
                <div className="cal-compass-month-grid">
                  {monthCells.map((cell) => {
                    if (!cell.inMonth) {
                      return <span key={cell.key} className="cal-compass-tile-pad" />;
                    }
                    const count = dailyDensityMap.get(cell.key) ?? 0;
                    const isSelected = cell.key === selectedKey;
                    return (
                      <button
                        key={cell.key}
                        type="button"
                        data-heat={heatLevel(count)}
                        className={`cal-compass-tile tabular-nums${isSelected ? ' is-selected' : ''}${cell.isToday ? ' is-today' : ''}`}
                        onClick={() => onSelectDate(cell.date, 'day')}
                        onMouseEnter={() =>
                          setHoveredTip(
                            count > 0
                              ? `${cell.key} · ${count} 项日程`
                              : `${cell.key} · 无日程`,
                          )
                        }
                        onMouseLeave={() => setHoveredTip(null)}
                      >
                        <span>{cell.date.getDate()}</span>
                        {cell.isToday ? (
                          <span className="cal-today-micro-dot" aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {activeTab === 'week' ? (
              <div className="cal-compass-week-wrap">
                <div className="cal-compass-week-heads">
                  <span className="cal-compass-week-spacer" />
                  {weekDays.map((day) => {
                    const isSelected = day.key === selectedKey;
                    return (
                      <button
                        key={day.key}
                        type="button"
                        className={`cal-compass-week-head${isSelected ? ' is-selected' : ''}${day.isToday ? ' is-today' : ''}`}
                        onClick={() => onSelectDate(day.date, 'day')}
                      >
                        <span className="cal-compass-week-dow">
                          {WEEKDAY_NARROW_ZH[day.weekdayIndex]}
                        </span>
                        <span className="cal-compass-week-num tabular-nums">
                          {day.date.getDate()}
                        </span>
                        {day.isToday ? (
                          <span className="cal-today-micro-dot" aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                <div className="cal-compass-week-body">
                  <div className="cal-compass-week-axis tabular-nums">
                    {WEEK_HOUR_LABELS.map((lbl) => (
                      <span key={lbl}>{lbl}</span>
                    ))}
                  </div>
                  <div className="cal-compass-week-cols">
                    {weekDays.map((day) => (
                      <div key={`wc-${day.key}`} className="cal-compass-week-col">
                        {HOURS_24.map((h) => {
                          const count =
                            hourlyDensityMap.get(`${day.key}_${h}`) ?? 0;
                          return (
                            <button
                              key={`${day.key}-${h}`}
                              type="button"
                              data-heat={heatLevel(count)}
                              className="cal-micro-bar"
                              aria-label={`${day.key} ${pad2(h)}:00`}
                              onClick={() => onSelectDate(day.date, 'day')}
                              onMouseEnter={() =>
                                setHoveredTip(
                                  count > 0
                                    ? `${day.key} ${pad2(h)}:00 · ${count} 项日程`
                                    : `${day.key} ${pad2(h)}:00 · 无日程`,
                                )
                              }
                              onMouseLeave={() => setHoveredTip(null)}
                            />
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}

            {activeTab === 'day' ? (
              <CalendarClockDial
                selectedDateKey={selectedKey}
                todayKey={todayKey}
                hourlyMap={hourlyDensityMap}
                onHoverTip={setHoveredTip}
                onPressDial={onToday}
              />
            ) : null}
          </div>
        </div>

        <span
          className={`cal-compass-caption tabular-nums${hoveredTip ? ' is-tip' : ''}`}
        >
          {hoveredTip ?? summaryCaption}
        </span>
      </div>

      {calendars.length > 0 ? (
        <div className="cal-compass-calendars">
          <span className="cal-compass-section-title">日历</span>
          <button
            type="button"
            className={`cal-compass-cal-row${calendars.every((c) => c.is_visible !== false) ? ' is-active' : ''}`}
            onClick={onShowAllCalendars}
          >
            <span className="cal-compass-cal-name">全部日历</span>
            {calendars.every((c) => c.is_visible !== false) ? (
              <Check size={12} strokeWidth={2} />
            ) : null}
          </button>
          {calendars.map((cal) => {
            const isVisible = cal.is_visible !== false;
            const hasSyncError = cal.sync_status === 'error' || cal.sync_status === 'reauth_required';
            const errTip = cal.sync_status === 'reauth_required' ? '需要重新授权，点击重试' : '同步失败，点击重试';
            return (
              <div key={cal.id} className="cal-compass-cal-item">
                <button
                  type="button" aria-pressed={isVisible}
                  className={`cal-compass-cal-row${isVisible ? '' : ' is-hidden'}`}
                  onClick={() => onToggleCalendarVisibility(cal.id)}
                >
                  <span className={`cal-filter-dot${isVisible ? '' : ' is-hidden'}`} aria-hidden="true" style={{ '--cal-swatch': resolveCalendarColorVar(cal.color) } as CSSProperties} />
                  <span className="cal-compass-cal-name">{cal.name}</span>
                </button>
                {hasSyncError ? (
                  <>
                    <span className="cal-sync-error-dot" aria-label={errTip} />
                    <ActionTooltip label={errTip}>
                      <button type="button" className="cal-sync-retry-btn" disabled={Boolean(syncingCalendarIds?.has(cal.id))} aria-label={`重试同步 ${cal.name}`} onClick={() => onRetrySync(cal.id)}>
                        <RefreshCw size={11} strokeWidth={2} />
                      </button>
                    </ActionTooltip>
                  </>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </aside>
  );
}
