import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import type {
  DashboardWidgetConfig,
  TableAggregateResponse,
  TableFieldView,
  TableRecordView,
  TableViewConfig,
} from '../../api/types';
import { formatCellDisplay } from '../../hooks/tables/tableContract';
import { toSeries } from './dashboardCatalog';
import {
  DashboardCartesianSvg,
  DashboardPieSvg,
  DashboardScatterSvg,
} from './TableDashboardSvgCharts';

export interface DashboardChartRendererProps {
  widget: DashboardWidgetConfig;
  data: TableAggregateResponse | null;
  totalRecords: number;
  fields: readonly TableFieldView[];
  records: readonly TableRecordView[];
  savedViews: readonly TableViewConfig[];
  onSelectSavedView?: (viewId: string) => void;
}

export function DashboardChartRenderer({
  widget,
  data,
  totalRecords,
  fields,
  records,
  savedViews,
  onSelectSavedView,
}: DashboardChartRendererProps): ReactNode {
  const hasMetric = Boolean(widget.metric_field);
  const hasSecondary = widget.type === 'combo' && Boolean(widget.secondary_metric_field);
  const series = toSeries(data, hasMetric, hasSecondary);

  if (widget.type === 'text') {
    return (
      <div className="tbd-text-note selectable">
        {widget.note_content?.trim() || '点击右上角编辑按钮填写指标说明、业务背景或结论纪要。'}
      </div>
    );
  }

  if (widget.type === 'view_embed') {
    const targetView = savedViews.find((v) => v.id === widget.embed_view_id) ?? savedViews[0] ?? null;
    const previewCols = fields.slice(0, 4);
    const previewRows = records.slice(0, 5);
    return (
      <div className="tbd-embed-wrap">
        <div className="tbd-embed-meta">
          <span className="tbd-embed-view-name">
            {targetView ? `${targetView.name} (${targetView.kind})` : '当前数据表预览'}
          </span>
          {targetView && onSelectSavedView ? (
            <button type="button" className="tables-btn-secondary" onClick={() => onSelectSavedView(targetView.id)}>
              <ExternalLink size={11} strokeWidth={1.8} />
              <span>打开视图</span>
            </button>
          ) : null}
        </div>
        {previewRows.length === 0 ? (
          <div className="tmv-chart-empty">暂无记录可预览</div>
        ) : (
          <div className="tbd-embed-table-wrap">
            <table className="tbd-embed-table">
              <thead>
                <tr>{previewCols.map((f) => <th key={f.id}>{f.name}</th>)}</tr>
              </thead>
              <tbody>
                {previewRows.map((rec) => (
                  <tr key={rec.id}>
                    {previewCols.map((f) => (
                      <td key={f.id} className="tabular-nums">
                        {formatCellDisplay(f, rec.data[f.key]) || '—'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  if (widget.type === 'kpi') {
    const primaryVal = hasMetric
      ? series.reduce((sum, s) => sum + s.value, 0)
      : data && data.rows.length > 0
        ? series.reduce((sum, s) => sum + s.count, 0)
        : totalRecords;
    return (
      <div className="tbd-kpi-body">
        <span className="tbd-kpi-big tabular-nums">
          {primaryVal.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
        </span>
        <span className="tbd-kpi-sub tabular-nums">
          共 {totalRecords.toLocaleString('zh-CN')} 条总记录
          {data ? ` · ${data.total_groups} 个分组` : ''}
        </span>
      </div>
    );
  }

  if (widget.type === 'progress') {
    const currentVal = hasMetric ? series.reduce((sum, s) => sum + s.value, 0) : totalRecords;
    const target = widget.target_value && widget.target_value > 0 ? widget.target_value : 100;
    const pct = Math.max(0, Math.min(100, Math.round((currentVal / target) * 100)));
    const circumference = 2 * Math.PI * 36;
    const dashOffset = circumference * (1 - pct / 100);
    return (
      <div className="tbd-progress-body">
        <svg viewBox="0 0 96 96" className="tbd-progress-ring" aria-label={`目标进度 ${pct}%`}>
          <circle cx={48} cy={48} r={36} className="tbd-ring-bg" />
          <circle
            cx={48}
            cy={48}
            r={36}
            className="tbd-ring-fg"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
          />
          <text x={48} y={52} textAnchor="middle" className="tbd-ring-text">{`${pct}%`}</text>
        </svg>
        <div className="tbd-progress-stats">
          <span className="tbd-progress-current tabular-nums">
            当前：{currentVal.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
          </span>
          <span className="tbd-progress-target tabular-nums">
            目标：{target.toLocaleString('zh-CN')}
          </span>
        </div>
      </div>
    );
  }

  if (widget.type === 'scatter') {
    return <DashboardScatterSvg title={widget.title} points={data?.scatter_points ?? []} />;
  }

  if (widget.type === 'wordcloud') {
    const words = data?.word_frequencies ?? [];
    if (words.length === 0) return <div className="tmv-chart-empty">请选择文本字段以生成词云</div>;
    const maxCount = Math.max(...words.map((w) => w.count), 1);
    return (
      <div className="tbd-wordcloud" role="list" aria-label={widget.title}>
        {words.slice(0, 36).map((item, idx) => (
          <span
            key={`${item.word}-${idx}`}
            role="listitem"
            className="tbd-word-pill"
            style={{ fontSize: `${(0.8 + (item.count / maxCount) * 0.9).toFixed(2)}em` }}
            title={`${item.word}: ${item.count}`}
          >
            {item.word}
            <sup className="tbd-word-cnt tabular-nums">{item.count}</sup>
          </span>
        ))}
      </div>
    );
  }

  if (series.length === 0) return <div className="tmv-chart-empty">暂无可聚合的数据</div>;

  if (widget.type === 'horizontal_bar') {
    const maxVal = Math.max(...series.map((s) => Math.abs(s.value)), 1);
    return (
      <div className="tmv-bar-list">
        {series.slice(0, 12).map((pt, idx) => {
          const pct = Math.max(3, Math.min(100, (Math.abs(pt.value) / maxVal) * 100));
          return (
            <div key={`${pt.label}-${idx}`} className="tmv-bar-row">
              <span className="tmv-bar-label" title={pt.label}>{pt.label}</span>
              <div className="tmv-bar-track">
                <div className="tmv-bar-fill" style={{ width: `${pct}%` }} />
              </div>
              <span className="tmv-bar-value tabular-nums">
                {pt.value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  if (widget.type === 'funnel') {
    const maxVal = Math.max(...series.map((s) => Math.abs(s.value)), 1);
    return (
      <div className="tbd-funnel-list">
        {series.slice(0, 8).map((pt, idx) => {
          const pct = Math.max(16, Math.round((Math.abs(pt.value) / maxVal) * 100));
          const ratio = Math.round((Math.abs(pt.value) / maxVal) * 100);
          return (
            <div key={`${pt.label}-${idx}`} className="tbd-funnel-row">
              <div
                className="tbd-funnel-bar"
                style={{ width: `${pct}%` }}
                title={`${pt.label}: ${pt.value} (${ratio}%)`}
              >
                <span className="tbd-funnel-label">{pt.label}</span>
                <span className="tbd-funnel-val tabular-nums">
                  {pt.value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ({ratio}%)
                </span>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  if (widget.type === 'pie' || widget.type === 'donut') {
    return <DashboardPieSvg title={widget.title} isDonut={widget.type === 'donut'} series={series} />;
  }

  return <DashboardCartesianSvg widget={widget} series={series} />;
}
