import { useEffect, useMemo, useState } from 'react';
import { Columns2, Settings2, Trash2 } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { aggregateTable } from '../../api/endpoints';
import type {
  AggregateMetric,
  AggregateMetricOp,
  AggregateTimeBucket,
  DashboardWidgetConfig,
  DashboardWidgetType,
  TableAggregateResponse,
  TableFieldView,
  TableId,
  TableRecordView,
  TableViewConfig,
} from '../../api/types';
import {
  isComputedField,
  isNumericStrongField,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';
import { DASHBOARD_WIDGET_CATALOG } from './dashboardCatalog';
import { DashboardChartRenderer } from './TableDashboardCharts';

const METRIC_OP_OPTIONS: Array<{ value: AggregateMetricOp; label: string }> = [
  { value: 'count', label: '计数' },
  { value: 'sum', label: '求和' },
  { value: 'avg', label: '平均' },
  { value: 'min', label: '最小' },
  { value: 'max', label: '最大' },
];

const TIME_BUCKET_OPTIONS = [
  { value: '', label: '不分桶' },
  { value: 'day', label: '按天' },
  { value: 'week', label: '按周' },
  { value: 'month', label: '按月' },
];

type WidgetFetchState =
  | { kind: 'idle'; data: TableAggregateResponse | null }
  | { kind: 'loading'; data: TableAggregateResponse | null }
  | { kind: 'error'; message: string };

export interface TableDashboardWidgetCardProps {
  tableId: TableId;
  widget: DashboardWidgetConfig;
  fields: readonly TableFieldView[];
  records: readonly TableRecordView[];
  totalRecords: number;
  savedViews: readonly TableViewConfig[];
  reloadTick: number;
  onUpdate: (next: DashboardWidgetConfig) => void;
  onRemove: () => void;
  onSelectSavedView: (viewId: string) => void;
}

export function TableDashboardWidgetCard({
  tableId,
  widget,
  fields,
  records,
  totalRecords,
  savedViews,
  reloadTick,
  onUpdate,
  onRemove,
  onSelectSavedView,
}: TableDashboardWidgetCardProps) {
  const [configMode, setConfigMode] = useState<'closed' | 'open'>('closed');
  const [fetchState, setFetchState] = useState<WidgetFetchState>({ kind: 'idle', data: null });

  const groupableFields = useMemo(() => fields.filter((f) => !isComputedField(f)), [fields]);
  const numericFields = useMemo(
    () => fields.filter((f) => !isComputedField(f) && isNumericStrongField(f)),
    [fields],
  );
  const textFields = useMemo(
    () =>
      fields.filter((f) => {
        const s = resolveStrongFieldType(f);
        return s === 'text' || s === 'select' || s === 'multi_select' || s === 'ai_field';
      }),
    [fields],
  );

  const needsAggregate = widget.type !== 'text' && widget.type !== 'view_embed';

  useEffect(() => {
    if (!needsAggregate) {
      setFetchState({ kind: 'idle', data: null });
      return;
    }

    const controller = new AbortController();
    const run = async () => {
      if (widget.type === 'scatter') {
        const xField = widget.x_field || numericFields[0]?.key;
        const yField = widget.y_field || numericFields[1]?.key || numericFields[0]?.key;
        if (!xField || !yField) {
          setFetchState({ kind: 'idle', data: null });
          return;
        }
        setFetchState((p) => ({ kind: 'loading', data: p.kind === 'error' ? null : p.data }));
        const res = await aggregateTable(
          tableId,
          { mode: 'scatter', x_field: xField, y_field: yField, label_field: widget.label_field || textFields[0]?.key || undefined, limit: 120 },
          controller.signal,
        );
        if (!controller.signal.aborted) setFetchState({ kind: 'idle', data: res });
        return;
      }

      if (widget.type === 'wordcloud') {
        const textField = widget.text_field || textFields[0]?.key;
        if (!textField) {
          setFetchState({ kind: 'idle', data: null });
          return;
        }
        setFetchState((p) => ({ kind: 'loading', data: p.kind === 'error' ? null : p.data }));
        const res = await aggregateTable(tableId, { mode: 'wordcloud', text_field: textField, limit: 40 }, controller.signal);
        if (!controller.signal.aborted) setFetchState({ kind: 'idle', data: res });
        return;
      }

      const groupField = widget.group_by_field || groupableFields[0]?.key;
      if (!groupField) {
        setFetchState({ kind: 'idle', data: null });
        return;
      }

      const metrics: AggregateMetric[] = [{ alias: 'count', op: 'count' }];
      if (widget.metric_field) {
        metrics.push({
          alias: 'metric_val',
          op: widget.metric_op && widget.metric_op !== 'count' ? widget.metric_op : 'sum',
          field: widget.metric_field,
        });
      }
      if (widget.type === 'combo' && widget.secondary_metric_field) {
        metrics.push({
          alias: 'secondary_val',
          op: widget.secondary_metric_op && widget.secondary_metric_op !== 'count' ? widget.secondary_metric_op : 'avg',
          field: widget.secondary_metric_field,
        });
      }

      setFetchState((p) => ({ kind: 'loading', data: p.kind === 'error' ? null : p.data }));
      const res = await aggregateTable(
        tableId,
        {
          mode: 'grouped',
          group_by: { field: groupField, time_bucket: widget.time_bucket ?? undefined },
          metrics,
          sort: { by: widget.metric_field ? 'metric_val' : 'count', dir: 'desc' },
          limit: 20,
        },
        controller.signal,
      );
      if (!controller.signal.aborted) setFetchState({ kind: 'idle', data: res });
    };

    run().catch((err) => {
      if (!controller.signal.aborted) setFetchState({ kind: 'error', message: humanizeApiError(err) });
    });

    return () => controller.abort();
  }, [
    groupableFields, needsAggregate, numericFields, reloadTick, tableId, textFields,
    widget.group_by_field, widget.label_field, widget.metric_field, widget.metric_op,
    widget.secondary_metric_field, widget.secondary_metric_op, widget.text_field,
    widget.time_bucket, widget.type, widget.x_field, widget.y_field,
  ]);

  return (
    <section className={`tbd-widget-card${widget.span === 2 ? ' is-span-2' : ''}`} aria-label={widget.title}>
      <header className="tbd-widget-head">
        <div className="tbd-widget-title-group">
          <h3 className="tbd-widget-title">{widget.title}</h3>
          <span className="tbd-widget-badge">
            {DASHBOARD_WIDGET_CATALOG.find((c) => c.type === widget.type)?.label ?? widget.type}
          </span>
        </div>

        <div className="tbd-widget-actions">
          <button
            type="button"
            className="tbd-icon-btn"
            title={widget.span === 2 ? '切换为半宽' : '切换为通栏'}
            aria-label="切换组件宽度"
            onClick={() => onUpdate({ ...widget, span: widget.span === 2 ? 1 : 2 })}
          >
            <Columns2 size={13} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className={`tbd-icon-btn${configMode === 'open' ? ' is-active' : ''}`}
            title="配置组件"
            aria-label="配置组件"
            onClick={() => setConfigMode((m) => (m === 'open' ? 'closed' : 'open'))}
          >
            <Settings2 size={13} strokeWidth={1.75} />
          </button>
          <button type="button" className="tbd-icon-btn is-danger" title="移除组件" aria-label="移除组件" onClick={onRemove}>
            <Trash2 size={13} strokeWidth={1.75} />
          </button>
        </div>
      </header>

      {configMode === 'open' ? (
        <div className="tbd-widget-config">
          <div className="tbd-cfg-row">
            <input
              type="text"
              className="roster-dialog-input"
              value={widget.title}
              aria-label="组件标题"
              placeholder="组件标题"
              onChange={(e) => onUpdate({ ...widget, title: e.target.value })}
            />
            <Select
              ariaLabel="图表类型"
              value={widget.type}
              onChange={(v) => onUpdate({ ...widget, type: v as DashboardWidgetType })}
              options={DASHBOARD_WIDGET_CATALOG.map((c) => ({ value: c.type, label: c.label }))}
            />
          </div>

          {widget.type === 'text' ? (
            <textarea
              className="tables-dialog-textarea tfc-prompt-area"
              value={widget.note_content ?? ''}
              placeholder="输入文本说明内容…"
              onChange={(e) => onUpdate({ ...widget, note_content: e.target.value })}
            />
          ) : widget.type === 'view_embed' ? (
            <Select
              ariaLabel="选择嵌入视图"
              value={widget.embed_view_id ?? ''}
              onChange={(v) => onUpdate({ ...widget, embed_view_id: v || undefined })}
              options={[
                { value: '', label: '默认当前表' },
                ...savedViews.map((v) => ({ value: v.id, label: `${v.name} (${v.kind})` })),
              ]}
            />
          ) : widget.type === 'scatter' ? (
            <div className="tbd-cfg-row">
              <Select
                ariaLabel="X 轴字段"
                value={widget.x_field ?? ''}
                onChange={(v) => onUpdate({ ...widget, x_field: v || undefined })}
                options={[{ value: '', label: 'X 轴数值列' }, ...numericFields.map((f) => ({ value: f.key, label: f.name }))]}
              />
              <Select
                ariaLabel="Y 轴字段"
                value={widget.y_field ?? ''}
                onChange={(v) => onUpdate({ ...widget, y_field: v || undefined })}
                options={[{ value: '', label: 'Y 轴数值列' }, ...numericFields.map((f) => ({ value: f.key, label: f.name }))]}
              />
            </div>
          ) : widget.type === 'wordcloud' ? (
            <Select
              ariaLabel="词云文本字段"
              value={widget.text_field ?? ''}
              onChange={(v) => onUpdate({ ...widget, text_field: v || undefined })}
              options={[{ value: '', label: '选择文本列' }, ...textFields.map((f) => ({ value: f.key, label: f.name }))]}
            />
          ) : (
            <div className="tbd-cfg-row">
              <Select
                ariaLabel="维度字段"
                value={widget.group_by_field ?? ''}
                onChange={(v) => onUpdate({ ...widget, group_by_field: v || undefined })}
                options={[{ value: '', label: '自动维度' }, ...groupableFields.map((f) => ({ value: f.key, label: f.name }))]}
              />
              <Select
                ariaLabel="指标字段"
                value={widget.metric_field ?? ''}
                onChange={(v) => onUpdate({ ...widget, metric_field: v || undefined })}
                options={[{ value: '', label: '记录计数' }, ...numericFields.map((f) => ({ value: f.key, label: f.name }))]}
              />
              <Select
                ariaLabel="聚合方式"
                value={widget.metric_op ?? 'count'}
                onChange={(v) => onUpdate({ ...widget, metric_op: v as AggregateMetricOp })}
                options={METRIC_OP_OPTIONS}
              />
              {widget.type === 'line' || widget.type === 'area' || widget.type === 'combo' ? (
                <Select
                  ariaLabel="时间分桶"
                  value={widget.time_bucket ?? ''}
                  onChange={(v) => onUpdate({ ...widget, time_bucket: (v || null) as AggregateTimeBucket | null })}
                  options={TIME_BUCKET_OPTIONS}
                />
              ) : null}
              {widget.type === 'progress' ? (
                <input
                  type="number"
                  className="roster-dialog-input"
                  value={String(widget.target_value ?? 100)}
                  aria-label="目标值"
                  placeholder="目标值"
                  onChange={(e) => onUpdate({ ...widget, target_value: Number(e.target.value) || 100 })}
                />
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      <div className="tbd-widget-body">
        {fetchState.kind === 'error' ? (
          <div className="tmv-dash-error" role="alert"><span>{fetchState.message}</span></div>
        ) : fetchState.kind === 'loading' && !fetchState.data ? (
          <div className="tmv-chart-empty" role="status">正在聚合计算…</div>
        ) : (
          <DashboardChartRenderer
            widget={widget}
            data={fetchState.data}
            totalRecords={totalRecords}
            fields={fields}
            records={records}
            savedViews={savedViews}
            onSelectSavedView={onSelectSavedView}
          />
        )}
      </div>
    </section>
  );
}
