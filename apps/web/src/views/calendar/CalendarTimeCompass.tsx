import { useMemo, useState, type CSSProperties } from 'react';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import type { CalendarId, CalendarSummary } from '../../api/types';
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
  getDayOfYear,
  heatLevel,
  MONTH_SHORT_ZH,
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
  selectedCalendarId: CalendarId | null;
  dailyDensityMap: ReadonlyMap<string, number>;
  hourlyDensityMap: ReadonlyMap<string, number>;
  monthEventCount: number;
  todayEventCount: number;
  onChangeViewMode: (mode: CalendarViewMode) => void;
  onSelectDate: (day: Date, nextMode?: CalendarViewMode) => void;
  onSelectMonth: (year: number, monthIndex: number) => void;
  onPrev: () => void;
  onNext: () => void;
  onToday: () => void;
  onSelectCalendar: (id: CalendarId | null) => void;
}

export function CalendarTimeCompass({
  anchorDate,
  todayKey,
  viewMode,
  calendars,
  selectedCalendarId,
  dailyDensityMap,
  hourlyDensityMap,
  monthEventCount,
  todayEventCount,
  onChangeViewMode,
  onSelectDate,
  onSelectMonth,
  onPrev,
  onNext,
  onToday,
  onSelectCalendar,
}: CalendarTimeCompassProps) {
  const [hoveredTip, setHoveredTip] = useState<string | null>(null);
  const activeTab: CompassTab = viewMode === 'agenda' ? 'month' : viewMode;
  const selectedKey = toDateKey(anchorDate);
  const currentYear = anchorDate.getFullYear();
  const dayOfYear = useMemo(() => getDayOfYear(new Date()), []);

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

  const compactRangeTitle = useMemo(() => {
    if (activeTab === 'year') return `${currentYear}年`;
    if (activeTab === 'month') {
      return `${currentYear}年${MONTH_SHORT_ZH[anchorDate.getMonth()]}`;
    }
    if (activeTab === 'week') {
      const first = weekDays[0]?.date;
      const last = weekDays[6]?.date;
      if (!first || !last) return '';
      return `${first.getMonth() + 1}/${first.getDate()} – ${last.getMonth() + 1}/${last.getDate()}`;
    }
    const dowIdx = anchorDate.getDay() === 0 ? 6 : anchorDate.getDay() - 1;
    return `${anchorDate.getMonth() + 1}/${anchorDate.getDate()} 周${WEEKDAY_NARROW_ZH[dowIdx]}`;
  }, [activeTab, anchorDate, currentYear, weekDays]);

  return (
    <aside className="cal-compass" aria-label="时间罗盘">
      <div className="cal-compass-stats">
        <div className="cal-compass-stat">
          <span className="cal-compass-stat-val tabular-nums">
            {monthEventCount}
          </span>
          <span className="cal-compass-stat-label">本月日程</span>
        </div>
        <div className="cal-compass-stat">
          <span className="cal-compass-stat-val tabular-nums">
            {todayEventCount}
          </span>
          <span className="cal-compass-stat-label">今日日程</span>
        </div>
        <div className="cal-compass-stat">
          <span className="cal-compass-stat-val tabular-nums">{dayOfYear}</span>
          <span className="cal-compass-stat-label">年度天数</span>
        </div>
      </div>

      <div className="cal-compass-block">
        <div className="cal-compass-tabs" role="tablist" aria-label="时间尺度">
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

        <div className="cal-compass-nav">
          <button
            type="button"
            className="cal-compass-nav-btn"
            aria-label="上一周期"
            onClick={onPrev}
          >
            <ChevronLeft size={14} strokeWidth={1.75} />
          </button>
          <span
            className={`cal-compass-nav-title tabular-nums${hoveredTip ? ' is-tip' : ''}`}
          >
            {hoveredTip ?? compactRangeTitle}
          </span>
          <button
            type="button"
            className="cal-compass-nav-btn"
            aria-label="下一周期"
            onClick={onNext}
          >
            <ChevronRight size={14} strokeWidth={1.75} />
          </button>
        </div>

        <div className="cal-compass-canvas">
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

      {calendars.length > 0 ? (
        <div className="cal-compass-calendars">
          <span className="cal-compass-section-title">日历</span>
          <button
            type="button"
            className={`cal-compass-cal-row${selectedCalendarId === null ? ' is-active' : ''}`}
            onClick={() => onSelectCalendar(null)}
          >
            <span className="cal-compass-cal-name">全部日历</span>
            {selectedCalendarId === null ? (
              <Check size={12} strokeWidth={2} />
            ) : null}
          </button>
          {calendars.map((cal) => {
            const isSelected = selectedCalendarId === cal.id;
            return (
              <button
                key={cal.id}
                type="button"
                className={`cal-compass-cal-row${isSelected ? ' is-active' : ''}`}
                onClick={() => onSelectCalendar(isSelected ? null : cal.id)}
              >
                <span
                  className="cal-filter-dot"
                  aria-hidden="true"
                  style={
                    {
                      '--cal-swatch': resolveCalendarColorVar(cal.color),
                    } as CSSProperties
                  }
                />
                <span className="cal-compass-cal-name">{cal.name}</span>
                {isSelected ? <Check size={12} strokeWidth={2} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </aside>
  );
}
