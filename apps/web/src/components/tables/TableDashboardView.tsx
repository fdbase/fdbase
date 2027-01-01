import { useCallback, useEffect, useMemo, useState } from 'react';
import { BarChart3, RefreshCw } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { aggregateTable } from '../../api/endpoints';
import type {
  AggregateMetric,
  AggregateMetricOp,
  TableAggregateResponse,
  TableFieldView,
  TableId,
} from '../../api/types';
import {
  isComputedField,
  resolveStrongFieldType,
  safeDisplayUnknown,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface TableDashboardViewProps {
  tableId: TableId;
  fields: TableFieldView[];
  totalRecords: number;
  groupByField: string;
  onChangeGroupByField: (fieldKey: string) => void;
}

type DashboardPhase =
  | { kind: 'loading' }
  | { kind: 'ready'; data: TableAggregateResponse }
  | { kind: 'error'; message: string };

const METRIC_OP_OPTIONS: Array<{ value: AggregateMetricOp; label: string }> = [
  { value: 'sum', label: '求和' },
  { value: 'avg', label: '平均' },
  { value: 'min', label: '最小' },
  { value: 'max', label: '最大' },
];

function extractNumericMetric(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function TableDashboardView({
  tableId,
  fields,
  totalRecords,
  groupByField,
  onChangeGroupByField,
}: TableDashboardViewProps) {
  const groupableFields = useMemo(
    () => fields.filter((f) => !isComputedField(f)),
    [fields],
  );
  const numericFields = useMemo(
    () =>
      fields.filter(
        (f) => !isComputedField(f) && resolveStrongFieldType(f) === 'number',
      ),
    [fields],
  );

  const effectiveGroupField = useMemo(() => {
    if (groupByField && groupableFields.some((f) => f.key === groupByField)) {
      return groupByField;
    }
    const preferred =
      groupableFields.find((f) => resolveStrongFieldType(f) === 'select') ??
      groupableFields[0];
    return preferred?.key ?? '';
  }, [groupByField, groupableFields]);

  const [metricFieldKey, setMetricFieldKey] = useState<string>('');
  const [metricOp, setMetricOp] = useState<AggregateMetricOp>('sum');
  const [reloadTick, setReloadTick] = useState(0);
  const [phase, setPhase] = useState<DashboardPhase>({ kind: 'loading' });

  const effectiveMetricField = useMemo(() => {
    if (metricFieldKey && numericFields.some((f) => f.key === metricFieldKey)) {
      return metricFieldKey;
    }
    return numericFields[0]?.key ?? '';
  }, [metricFieldKey, numericFields]);

  const fetchAggregate = useCallback(
    (signal: AbortSignal) => {
      if (!effectiveGroupField) {
        setPhase({
          kind: 'ready',
          data: { table_id: tableId, rows: [], total_groups: 0 },
        });
        return;
      }

      const metrics: AggregateMetric[] = [{ alias: 'count', op: 'count' }];
      if (effectiveMetricField) {
        metrics.push({
          alias: 'metric_val',
          op: metricOp,
          field: effectiveMetricField,
        });
      }

      setPhase({ kind: 'loading' });
      aggregateTable(
        tableId,
        {
          group_by: { field: effectiveGroupField },
          metrics,
          sort: {
            by: effectiveMetricField ? 'metric_val' : 'count',
            dir: 'desc',
          },
          limit: 20,
        },
        signal,
      )
        .then((res) => {
          if (!signal.aborted) {
            setPhase({ kind: 'ready', data: res });
          }
        })
        .catch((err) => {
          if (!signal.aborted) {
            setPhase({ kind: 'error', message: humanizeApiError(err) });
          }
        });
    },
    [effectiveGroupField, effectiveMetricField, metricOp, tableId],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchAggregate(controller.signal);
    return () => controller.abort();
  }, [fetchAggregate, reloadTick]);

  const rows = useMemo(
    () => (phase.kind === 'ready' ? phase.data.rows : []),
    [phase],
  );
  const totalGroups = phase.kind === 'ready' ? phase.data.total_groups : 0;

  const aggregatedTotalCount = useMemo(
    () =>
      rows.reduce((acc, row) => acc + extractNumericMetric(row.metrics.count), 0),
    [rows],
  );

  const aggregatedMetricSummary = useMemo(() => {
    if (!effectiveMetricField || rows.length === 0) return null;
    const vals = rows.map((row) =>
      extractNumericMetric(row.metrics.metric_val),
    );
    if (metricOp === 'sum') return vals.reduce((a, b) => a + b, 0);
    if (metricOp === 'avg') {
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    }
    if (metricOp === 'min') return Math.min(...vals);
    return Math.max(...vals);
  }, [effectiveMetricField, metricOp, rows]);

  const maxBarValue = useMemo(() => {
    let maxVal = 0;
    for (const row of rows) {
      const val = effectiveMetricField
        ? Math.abs(extractNumericMetric(row.metrics.metric_val))
        : extractNumericMetric(row.metrics.count);
      if (val > maxVal) maxVal = val;
    }
    return maxVal || 1;
  }, [effectiveMetricField, rows]);

  const groupFieldMeta = groupableFields.find(
    (f) => f.key === effectiveGroupField,
  );
  const metricFieldMeta = numericFields.find(
    (f) => f.key === effectiveMetricField,
  );
  const metricOpLabel =
    METRIC_OP_OPTIONS.find((m) => m.value === metricOp)?.label ?? '指标';

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-subbar-label">维度</span>
          <Select
            className="tmv-subbar-select"
            ariaLabel="仪表盘分组维度"
            value={effectiveGroupField}
            onChange={onChangeGroupByField}
            options={
              groupableFields.length > 0
                ? groupableFields.map((f) => ({ value: f.key, label: f.name }))
                : [{ value: '', label: '无可用字段' }]
            }
          />

          {numericFields.length > 0 ? (
            <>
              <span className="tmv-subbar-label">指标</span>
              <Select
                className="tmv-subbar-select"
                ariaLabel="数值统计字段"
                value={effectiveMetricField}
                onChange={setMetricFieldKey}
                options={numericFields.map((f) => ({
                  value: f.key,
                  label: f.name,
                }))}
              />
              <Select
                className="tmv-subbar-select"
                ariaLabel="聚合方式"
                value={metricOp}
                onChange={(next) => setMetricOp(next as AggregateMetricOp)}
                options={METRIC_OP_OPTIONS}
              />
            </>
          ) : null}
        </div>

        <button
          type="button"
          className="tables-btn-secondary"
          disabled={phase.kind === 'loading'}
          onClick={() => setReloadTick((prev) => prev + 1)}
        >
          <RefreshCw size={12} strokeWidth={1.8} />
          <span>刷新统计</span>
        </button>
      </div>

      <div className="tmv-scroll tmv-dash-scroll">
        <div className="tmv-dash-wrap" role="region" aria-label="数据仪表盘">
          {phase.kind === 'error' ? (
            <div className="tmv-dash-error" role="alert">
              <span>聚合统计加载失败：{phase.message}</span>
              <button
                type="button"
                className="tables-btn-secondary"
                onClick={() => setReloadTick((prev) => prev + 1)}
              >
                重试
              </button>
            </div>
          ) : null}

          <div className="tmv-kpi-grid">
            <div className="tmv-kpi-card">
              <span className="tmv-kpi-label">总记录数</span>
              <span className="tmv-kpi-value tabular-nums">
                {totalRecords.toLocaleString('zh-CN')}
              </span>
            </div>

            <div className="tmv-kpi-card">
              <span className="tmv-kpi-label">
                {groupFieldMeta ? `${groupFieldMeta.name} 分组数` : '分组数'}
              </span>
              <span className="tmv-kpi-value tabular-nums">
                {totalGroups.toLocaleString('zh-CN')}
              </span>
            </div>

            {metricFieldMeta && aggregatedMetricSummary !== null ? (
              <div className="tmv-kpi-card">
                <span className="tmv-kpi-label">
                  {metricFieldMeta.name}（{metricOpLabel}）
                </span>
                <span className="tmv-kpi-value tabular-nums">
                  {aggregatedMetricSummary.toLocaleString('zh-CN', {
                    maximumFractionDigits: 2,
                  })}
                </span>
              </div>
            ) : (
              <div className="tmv-kpi-card">
                <span className="tmv-kpi-label">Top 20 分组记录</span>
                <span className="tmv-kpi-value tabular-nums">
                  {aggregatedTotalCount.toLocaleString('zh-CN')}
                </span>
              </div>
            )}
          </div>

          <section className="tmv-chart-card" aria-label="分组分布柱状图">
            <header className="tmv-chart-head">
              <h3 className="tmv-chart-title">
                按「{groupFieldMeta?.name ?? '字段'}」分布
              </h3>
              <span className="tmv-subbar-hint tabular-nums">
                {phase.kind === 'loading'
                  ? '统计中…'
                  : `显示前 ${rows.length} 组`}
              </span>
            </header>

            {phase.kind === 'loading' && rows.length === 0 ? (
              <div className="tmv-chart-empty" role="status">
                正在聚合计算…
              </div>
            ) : rows.length === 0 ? (
              <div className="tmv-chart-empty">暂无可聚合的数据</div>
            ) : (
              <div className="tmv-bar-list">
                {rows.map((row, idx) => {
                  const groupLabel =
                    row.group === null || row.group === undefined || row.group === ''
                      ? '（空）'
                      : safeDisplayUnknown(row.group);
                  const countVal = extractNumericMetric(row.metrics.count);
                  const metricVal = effectiveMetricField
                    ? extractNumericMetric(row.metrics.metric_val)
                    : countVal;
                  const pct = Math.max(
                    3,
                    Math.min(100, (Math.abs(metricVal) / maxBarValue) * 100),
                  );

                  return (
                    <div key={`${groupLabel}-${idx}`} className="tmv-bar-row">
                      <span className="tmv-bar-label" title={groupLabel}>
                        {groupLabel}
                      </span>
                      <div className="tmv-bar-track">
                        <div
                          className="tmv-bar-fill"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="tmv-bar-value tabular-nums">
                        {effectiveMetricField
                          ? `${metricVal.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} (${countVal})`
                          : countVal.toLocaleString('zh-CN')}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
