import { useMemo } from 'react';
import { parseDateKey } from './calendarDateHelpers';
import {
  buildYearMonthGrids,
  heatLevel,
  WEEKDAY_NARROW_ZH,
} from './calendarHorizonHelpers';

export interface CalendarYearViewProps {
  anchorDate: Date;
  todayKey: string;
  dailyDensityMap: ReadonlyMap<string, number>;
  onSelectMonth: (year: number, monthIndex: number) => void;
  onSelectDay: (day: Date) => void;
}

export function CalendarYearView({
  anchorDate,
  todayKey,
  dailyDensityMap,
  onSelectMonth,
  onSelectDay,
}: CalendarYearViewProps) {
  const year = anchorDate.getFullYear();
  const months = useMemo(
    () => buildYearMonthGrids(year, todayKey),
    [year, todayKey],
  );

  return (
    <div className="cal-year-panorama">
      {months.map((month) => {
        const isCurrentMonth = todayKey.startsWith(month.monthKey);
        let total = 0;
        for (const c of month.cells) {
          if (c.dateKey) total += dailyDensityMap.get(c.dateKey) ?? 0;
        }

        return (
          <section key={month.monthKey} className="cal-year-card">
            <button
              type="button"
              className="cal-year-card-head"
              onClick={() => onSelectMonth(year, month.monthIndex)}
            >
              <span className={isCurrentMonth ? 'is-current' : undefined}>
                {month.label}
              </span>
              {total > 0 ? (
                <span className="cal-year-card-count tabular-nums">
                  {total} 项
                </span>
              ) : null}
            </button>

            <div className="cal-year-weekdays">
              {WEEKDAY_NARROW_ZH.map((w) => (
                <span key={w}>{w}</span>
              ))}
            </div>

            <div className="cal-year-days">
              {month.cells.map((cell) => {
                if (cell.isPad || !cell.dateKey) {
                  return <span key={cell.key} className="cal-year-pad" />;
                }
                const count = dailyDensityMap.get(cell.dateKey) ?? 0;
                const parsed = parseDateKey(cell.dateKey);
                return (
                  <button
                    key={cell.key}
                    type="button"
                    data-heat={heatLevel(count)}
                    className={`cal-year-day tabular-nums${cell.isToday ? ' is-today' : ''}`}
                    aria-label={`${cell.dateKey} · ${count} 项日程`}
                    onClick={() => {
                      if (parsed) onSelectDay(parsed);
                    }}
                  >
                    {cell.day}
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
