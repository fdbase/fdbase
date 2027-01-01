import { useEffect, useMemo, useState } from 'react';
import { pad2 } from './calendarDateHelpers';

const CLOCK_POSITIONS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

export interface CalendarClockDialProps {
  selectedDateKey: string;
  todayKey: string;
  hourlyMap: ReadonlyMap<string, number>;
  onHoverTip: (tip: string | null) => void;
  onPressDial: () => void;
}

export function CalendarClockDial({
  selectedDateKey,
  todayKey,
  hourlyMap,
  onHoverTip,
  onPressDial,
}: CalendarClockDialProps) {
  const isViewingToday = selectedDateKey === todayKey;
  const [hoveredPos, setHoveredPos] = useState<number | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    if (!isViewingToday) return;
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, [isViewingToday]);

  const secondOffset = useMemo(() => {
    const d = new Date();
    return d.getSeconds() + d.getMilliseconds() / 1000;
  }, []);

  const lastActiveHour = useMemo(() => {
    if (isViewingToday) return null;
    for (let h = 23; h >= 0; h -= 1) {
      if ((hourlyMap.get(`${selectedDateKey}_${h}`) ?? 0) > 0) return h;
    }
    return null;
  }, [hourlyMap, isViewingToday, selectedDateKey]);

  const cx = 105;
  const cy = 105;
  const rOrbit = 86;
  const rTickOut = 76;
  const rTickInNormal = 65;
  const rTickInCardinal = 60;
  const rInnerGuide = 44;

  const hourValue = isViewingToday
    ? (now.getHours() % 12) + now.getMinutes() / 60
    : lastActiveHour !== null
      ? lastActiveHour % 12
      : 0;
  const hourRad = (((hourValue / 12) * 360 - 90) * Math.PI) / 180;
  const minuteDeg = isViewingToday
    ? ((now.getMinutes() + now.getSeconds() / 60) / 60) * 360 - 90
    : -90;
  const minuteRad = (minuteDeg * Math.PI) / 180;

  const handleHover = (pos: number | null) => {
    setHoveredPos(pos);
    if (pos === null) {
      onHoverTip(null);
      return;
    }
    const am = hourlyMap.get(`${selectedDateKey}_${pos}`) ?? 0;
    const pm = hourlyMap.get(`${selectedDateKey}_${pos + 12}`) ?? 0;
    if (am + pm > 0) {
      const parts: string[] = [];
      if (am > 0) parts.push(`${pad2(pos)}:00 (${am})`);
      if (pm > 0) parts.push(`${pad2(pos + 12)}:00 (${pm})`);
      onHoverTip(`${selectedDateKey} · ${parts.join(' / ')}`);
    } else {
      const label = pos === 0 ? '12:00 / 00:00' : `${pos}:00`;
      onHoverTip(`${selectedDateKey} ${label} · 无日程`);
    }
  };

  return (
    <div className="cal-clock-wrap">
      <button
        type="button"
        className="cal-clock-btn"
        aria-label={`${selectedDateKey} 日程表盘`}
        onClick={onPressDial}
      >
        <svg viewBox="0 0 210 210" className="cal-clock-svg" aria-hidden="true">
          <circle
            cx={cx}
            cy={cy}
            r={rInnerGuide}
            fill="none"
            strokeWidth="1"
            strokeDasharray="2.5 4"
            className="cal-clock-inner-ring"
          />
          <circle
            cx={cx}
            cy={cy}
            r={rOrbit}
            fill="none"
            strokeWidth="1.4"
            strokeDasharray="3 4.5"
            className="cal-clock-outer-ring"
          />

          {CLOCK_POSITIONS.map((pos) => {
            const total =
              (hourlyMap.get(`${selectedDateKey}_${pos}`) ?? 0) +
              (hourlyMap.get(`${selectedDateKey}_${pos + 12}`) ?? 0);
            const isCardinal = pos % 3 === 0;
            const isHovered = hoveredPos === pos;
            const angleRad = (((pos / 12) * 360 - 90) * Math.PI) / 180;
            const cos = Math.cos(angleRad);
            const sin = Math.sin(angleRad);
            const rIn = isCardinal ? rTickInCardinal : rTickInNormal;
            const xGem = cx + (rTickOut + 2) * cos;
            const yGem = cy + (rTickOut + 2) * sin;

            return (
              <g key={pos}>
                <line
                  x1={cx + rIn * cos}
                  y1={cy + rIn * sin}
                  x2={cx + rTickOut * cos}
                  y2={cy + rTickOut * sin}
                  strokeLinecap="round"
                  className={
                    total > 0 || isHovered
                      ? 'cal-clock-tick is-active'
                      : isCardinal
                        ? 'cal-clock-tick is-cardinal'
                        : 'cal-clock-tick'
                  }
                />
                {total > 0 ? (
                  <g>
                    <circle
                      cx={xGem}
                      cy={yGem}
                      r={isHovered ? 4 : 3}
                      className="cal-clock-gem"
                    />
                    <circle
                      cx={xGem}
                      cy={yGem}
                      r="1.2"
                      className="cal-clock-gem-core"
                    />
                  </g>
                ) : null}
                <line
                  x1={cx + (rIn - 6) * cos}
                  y1={cy + (rIn - 6) * sin}
                  x2={cx + (rTickOut + 8) * cos}
                  y2={cy + (rTickOut + 8) * sin}
                  stroke="transparent"
                  strokeWidth="16"
                  onMouseEnter={() => handleHover(pos)}
                  onMouseLeave={() => handleHover(null)}
                />
              </g>
            );
          })}

          <text x={cx} y="14" textAnchor="middle" className="cal-clock-num tabular-nums">
            12
          </text>
          <text x="198" y={cy + 4} textAnchor="middle" className="cal-clock-num tabular-nums">
            3
          </text>
          <text x={cx} y="205" textAnchor="middle" className="cal-clock-num tabular-nums">
            6
          </text>
          <text x="12" y={cy + 4} textAnchor="middle" className="cal-clock-num tabular-nums">
            9
          </text>

          <line
            x1={cx}
            y1={cy}
            x2={cx + 32 * Math.cos(hourRad)}
            y2={cy + 32 * Math.sin(hourRad)}
            strokeLinecap="round"
            className={`cal-clock-hour-hand${isViewingToday ? '' : ' is-muted'}`}
          />
          <line
            x1={cx}
            y1={cy}
            x2={cx + 48 * Math.cos(minuteRad)}
            y2={cy + 48 * Math.sin(minuteRad)}
            strokeLinecap="round"
            className={`cal-clock-minute-hand${isViewingToday ? '' : ' is-muted'}`}
          />
          <circle cx={cx} cy={cy} r="3.5" className="cal-clock-pinion" />
          <circle cx={cx} cy={cy} r="1.2" className="cal-clock-pinion-hole" />

          {isViewingToday ? (
            <g
              className="cal-clock-satellite"
              style={{
                animationDelay: `-${secondOffset}s`,
                transformOrigin: `${cx}px ${cy}px`,
              }}
            >
              <circle cx={cx} cy={cy - rOrbit} r="3.2" className="cal-clock-gem" />
              <circle cx={cx} cy={cy - rOrbit} r="1.2" className="cal-clock-gem-core" />
            </g>
          ) : lastActiveHour !== null ? (
            <g
              style={{
                transform: `rotate(${((lastActiveHour % 12) / 12) * 360}deg)`,
                transformOrigin: `${cx}px ${cy}px`,
              }}
            >
              <circle cx={cx} cy={cy - rOrbit} r="2.8" className="cal-clock-gem" />
              <circle cx={cx} cy={cy - rOrbit} r="1" className="cal-clock-gem-core" />
            </g>
          ) : null}
        </svg>
      </button>
    </div>
  );
}
