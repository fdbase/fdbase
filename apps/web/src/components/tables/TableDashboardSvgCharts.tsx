import type {
  AggregateScatterPoint,
  DashboardWidgetConfig,
} from '../../api/types';
import { SERIES_COLOR_TOKENS, type SeriesPoint } from './dashboardCatalog';

function describeArcPath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  startAngle: number,
  endAngle: number,
): string {
  const rad = (deg: number) => ((deg - 90) * Math.PI) / 180;
  const x1 = cx + rOuter * Math.cos(rad(startAngle));
  const y1 = cy + rOuter * Math.sin(rad(startAngle));
  const x2 = cx + rOuter * Math.cos(rad(endAngle));
  const y2 = cy + rOuter * Math.sin(rad(endAngle));
  const largeArc = endAngle - startAngle > 180 ? 1 : 0;
  if (rInner <= 0) {
    return `M ${cx} ${cy} L ${x1} ${y1} A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2} ${y2} Z`;
  }
  const ix1 = cx + rInner * Math.cos(rad(endAngle));
  const iy1 = cy + rInner * Math.sin(rad(endAngle));
  const ix2 = cx + rInner * Math.cos(rad(startAngle));
  const iy2 = cy + rInner * Math.sin(rad(startAngle));
  return `M ${x1} ${y1} A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${rInner} ${rInner} 0 ${largeArc} 0 ${ix2} ${iy2} Z`;
}

export function DashboardScatterSvg({
  title,
  points,
}: {
  title: string;
  points: readonly AggregateScatterPoint[];
}) {
  if (points.length === 0) {
    return <div className="tmv-chart-empty">请选择 X/Y 数值字段以生成散点图</div>;
  }
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  return (
    <svg viewBox="0 0 320 180" className="tbd-svg-chart" role="img" aria-label={title}>
      <line x1={32} y1={152} x2={304} y2={152} className="tbd-axis-line" />
      <line x1={32} y1={16} x2={32} y2={152} className="tbd-axis-line" />
      {points.slice(0, 120).map((pt, idx) => {
        const cx = 36 + ((pt.x - minX) / spanX) * 260;
        const cy = 148 - ((pt.y - minY) / spanY) * 124;
        const tip = `${pt.label ? `${pt.label}: ` : ''}(${pt.x}, ${pt.y})`;
        return (
          <circle key={idx} cx={cx} cy={cy} r={4} className="tbd-scatter-dot">
            <title>{tip}</title>
          </circle>
        );
      })}
      <text x={32} y={168} className="tbd-axis-label">{minX.toFixed(1)}</text>
      <text x={304} y={168} textAnchor="end" className="tbd-axis-label">{maxX.toFixed(1)}</text>
    </svg>
  );
}

export function DashboardPieSvg({
  title,
  isDonut,
  series,
}: {
  title: string;
  isDonut: boolean;
  series: readonly SeriesPoint[];
}) {
  const sliceItems = series.slice(0, 8).filter((s) => Math.abs(s.value) > 0);
  const total = sliceItems.reduce((acc, s) => acc + Math.abs(s.value), 0) || 1;
  let cursor = 0;
  const rInner = isDonut ? 32 : 0;

  return (
    <div className="tbd-pie-wrap">
      <svg viewBox="0 0 140 140" className="tbd-pie-svg" role="img" aria-label={title}>
        {sliceItems.map((pt, idx) => {
          const sweep = Math.max(1, (Math.abs(pt.value) / total) * 359.9);
          const start = cursor;
          cursor += sweep;
          const pct = Math.round((Math.abs(pt.value) / total) * 100);
          return (
            <path
              key={`${pt.label}-${idx}`}
              d={describeArcPath(70, 70, 60, rInner, start, start + sweep)}
              fill={SERIES_COLOR_TOKENS[idx % SERIES_COLOR_TOKENS.length]}
            >
              <title>{`${pt.label}: ${pt.value} (${pct}%)`}</title>
            </path>
          );
        })}
        {isDonut ? (
          <text x={70} y={74} textAnchor="middle" className="tbd-ring-text">
            {total.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}
          </text>
        ) : null}
      </svg>
      <div className="tbd-pie-legend">
        {sliceItems.map((pt, idx) => (
          <div key={`${pt.label}-${idx}`} className="tbd-legend-row">
            <span
              className="tbd-legend-dot"
              style={{ backgroundColor: SERIES_COLOR_TOKENS[idx % SERIES_COLOR_TOKENS.length] }}
            />
            <span className="tbd-legend-label" title={pt.label}>{pt.label}</span>
            <span className="tbd-legend-val tabular-nums">
              {Math.round((Math.abs(pt.value) / total) * 100)}%
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function DashboardCartesianSvg({
  widget,
  series,
}: {
  widget: DashboardWidgetConfig;
  series: readonly SeriesPoint[];
}) {
  const plotItems = series.slice(0, 12);
  const maxVal = Math.max(...plotItems.map((s) => Math.abs(s.value)), 1);
  const maxSec = Math.max(...plotItems.map((s) => Math.abs(s.secondary ?? s.count)), 1);
  const width = 320;
  const height = 180;
  const padL = 26;
  const padR = 12;
  const padT = 16;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const stepX = plotW / Math.max(plotItems.length, 1);

  const coords = plotItems.map((pt, idx) => {
    const cx = padL + stepX * idx + stepX / 2;
    const h = (Math.abs(pt.value) / maxVal) * plotH;
    const cy = padT + plotH - h;
    const secVal = pt.secondary ?? pt.count;
    const secY = padT + plotH - (Math.abs(secVal) / maxSec) * plotH;
    return { pt, cx, cy, h, secY, secVal };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.cx.toFixed(1)} ${c.cy.toFixed(1)}`).join(' ');
  const comboLinePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.cx.toFixed(1)} ${c.secY.toFixed(1)}`).join(' ');
  const areaPath =
    coords.length > 0
      ? `${linePath} L ${coords[coords.length - 1].cx.toFixed(1)} ${padT + plotH} L ${coords[0].cx.toFixed(1)} ${padT + plotH} Z`
      : '';

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="tbd-svg-chart" role="img" aria-label={widget.title}>
      <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} className="tbd-axis-line" />
      {(widget.type === 'bar' || widget.type === 'combo') &&
        coords.map((c, idx) => {
          const barW = Math.max(8, Math.min(28, stepX * 0.6));
          return (
            <rect key={`b-${idx}`} x={c.cx - barW / 2} y={c.cy} width={barW} height={Math.max(2, c.h)} rx={3} className="tbd-bar-rect">
              <title>{`${c.pt.label}: ${c.pt.value}`}</title>
            </rect>
          );
        })}

      {widget.type === 'area' && areaPath ? <path d={areaPath} className="tbd-area-fill" /> : null}

      {(widget.type === 'line' || widget.type === 'area') && linePath ? (
        <>
          <path d={linePath} className="tbd-line-path" />
          {coords.map((c, idx) => (
            <circle key={`d-${idx}`} cx={c.cx} cy={c.cy} r={3.5} className="tbd-line-dot">
              <title>{`${c.pt.label}: ${c.pt.value}`}</title>
            </circle>
          ))}
        </>
      ) : null}

      {widget.type === 'combo' && comboLinePath ? (
        <>
          <path d={comboLinePath} className="tbd-combo-line" />
          {coords.map((c, idx) => (
            <circle key={`cd-${idx}`} cx={c.cx} cy={c.secY} r={3} className="tbd-combo-dot">
              <title>{`${c.pt.label}: ${c.secVal}`}</title>
            </circle>
          ))}
        </>
      ) : null}

      {coords.map((c, idx) => (
        <text key={`lbl-${idx}`} x={c.cx} y={height - 10} textAnchor="middle" className="tbd-axis-label">
          {c.pt.label.length > 6 ? `${c.pt.label.slice(0, 5)}…` : c.pt.label}
        </text>
      ))}
    </svg>
  );
}
