import { useMemo, useState } from 'react';
import { CalendarRange, Diamond, GanttChart } from 'lucide-react';
import type { TableFieldView, TableRecordView } from '../../api/types';
import {
  buildGanttLayout,
  formatCellDisplay,
  resolveStrongFieldType,
  type GanttZoomLevel,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface TableGanttViewProps {
  fields: TableFieldView[];
  records: TableRecordView[];
  memberNameMap: ReadonlyMap<string, string>;
  dateField: string;
  onChangeDateField: (fieldKey: string) => void;
  endDateField: string;
  onChangeEndDateField: (fieldKey: string) => void;
  onOpenRecord: (record: TableRecordView) => void;
}

const ZOOM_OPTIONS: Array<{ value: GanttZoomLevel; label: string }> = [
  { value: 'day', label: '日' },
  { value: 'week', label: '周' },
  { value: 'month', label: '月' },
];

function getRecordTitle(
  record: TableRecordView,
  fields: readonly TableFieldView[],
  memberNameMap: ReadonlyMap<string, string>,
): string {
  const firstText = fields.find((f) => resolveStrongFieldType(f) === 'text');
  if (firstText) {
    const val = formatCellDisplay(firstText, record.data[firstText.key], memberNameMap).trim();
    if (val) return val;
  }
  for (const field of fields) {
    const formatted = formatCellDisplay(field, record.data[field.key], memberNameMap).trim();
    if (formatted) return formatted;
  }
  return `记录 ${record.id.slice(0, 8)}`;
}

export function TableGanttView({
  fields,
  records,
  memberNameMap,
  dateField,
  onChangeDateField,
  endDateField,
  onChangeEndDateField,
  onOpenRecord,
}: TableGanttViewProps) {
  const [zoom, setZoom] = useState<GanttZoomLevel>('week');

  const dateCandidateFields = useMemo(
    () =>
      fields.filter((f) => {
        const s = resolveStrongFieldType(f);
        return s === 'date' || s === 'date_range';
      }),
    [fields],
  );

  const plainDateFields = useMemo(
    () => fields.filter((f) => resolveStrongFieldType(f) === 'date'),
    [fields],
  );

  const layout = useMemo(
    () => buildGanttLayout(fields, records, dateField, endDateField, zoom),
    [dateField, endDateField, fields, records, zoom],
  );

  const startIsRange =
    layout.startField !== null &&
    resolveStrongFieldType(layout.startField) === 'date_range';

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <GanttChart size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-subbar-label">开始 / 排期</span>
          <Select
            className="tmv-subbar-select"
            ariaLabel="甘特图开始日期字段"
            value={layout.startField?.key ?? ''}
            onChange={onChangeDateField}
            options={
              dateCandidateFields.length > 0
                ? dateCandidateFields.map((f) => ({ value: f.key, label: f.name }))
                : [{ value: '', label: '无日期字段' }]
            }
          />

          {!startIsRange && plainDateFields.length > 1 ? (
            <>
              <span className="tmv-subbar-label">结束日期</span>
              <Select
                className="tmv-subbar-select"
                ariaLabel="甘特图结束日期字段"
                value={layout.endField?.key ?? ''}
                onChange={onChangeEndDateField}
                options={[
                  { value: '', label: '同开始日期（里程碑）' },
                  ...plainDateFields
                    .filter((f) => f.key !== layout.startField?.key)
                    .map((f) => ({ value: f.key, label: f.name })),
                ]}
              />
            </>
          ) : null}
        </div>

        <div className="tmv-subbar-left">
          <span className="tmv-subbar-hint tabular-nums">
            {layout.bars.length} 条排期
          </span>
          <div className="tfv-zoom-group" role="radiogroup" aria-label="时间轴缩放">
            {ZOOM_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={zoom === opt.value}
                className={`tfv-zoom-btn${zoom === opt.value ? ' is-active' : ''}`}
                onClick={() => setZoom(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {dateCandidateFields.length === 0 ? (
        <div className="tmv-empty">
          当前数据表尚无「日期」或「日期范围」字段，请先添加日期列以启用甘特图。
        </div>
      ) : (
        <div className="tmv-scroll tfv-gantt-scroll">
          <div className="tfv-gantt-board" role="region" aria-label="甘特图视图">
            <div className="tfv-gantt-header">
              <div className="tfv-gantt-label-col">记录 / 任务</div>
              <div className="tfv-gantt-timeline-head">
                {layout.ticks.map((tick) => (
                  <span
                    key={tick.iso}
                    className="tfv-gantt-tick tabular-nums"
                    style={{ left: `${tick.leftPct}%` }}
                  >
                    {tick.label}
                  </span>
                ))}
              </div>
            </div>

            {layout.bars.length === 0 ? (
              <div className="tfv-gantt-empty">
                <CalendarRange size={16} strokeWidth={1.75} />
                <span>暂无已设置日期的记录，点击下方未排期记录可快速补充日期。</span>
              </div>
            ) : (
              <div className="tfv-gantt-rows">
                {layout.bars.map((bar) => {
                  const title = getRecordTitle(bar.record, fields, memberNameMap);
                  const dateSpan = bar.isMilestone
                    ? bar.startIso
                    : `${bar.startIso} ~ ${bar.endIso}`;
                  return (
                    <div key={bar.record.id} className="tfv-gantt-row">
                      <button
                        type="button"
                        className="tfv-gantt-row-title"
                        onClick={() => onOpenRecord(bar.record)}
                        title={`${title} (${dateSpan})`}
                      >
                        <span className="tfv-gantt-row-name">{title}</span>
                        <span className="tfv-gantt-row-dates tabular-nums">
                          {dateSpan}
                        </span>
                      </button>

                      <div className="tfv-gantt-track">
                        {layout.ticks.map((tick) => (
                          <span
                            key={tick.iso}
                            className="tfv-gantt-gridline"
                            style={{ left: `${tick.leftPct}%` }}
                            aria-hidden="true"
                          />
                        ))}
                        {bar.isMilestone ? (
                          <button
                            type="button"
                            className="tfv-gantt-milestone"
                            style={{ left: `${bar.leftPct}%` }}
                            title={`里程碑：${title} (${bar.startIso})`}
                            onClick={() => onOpenRecord(bar.record)}
                          >
                            <Diamond size={12} strokeWidth={2} />
                            <span className="tfv-gantt-bar-text">{title}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="tfv-gantt-bar"
                            style={{
                              left: `${bar.leftPct}%`,
                              width: `${bar.widthPct}%`,
                            }}
                            title={`${title} (${dateSpan})`}
                            onClick={() => onOpenRecord(bar.record)}
                          >
                            <span className="tfv-gantt-bar-text">{title}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {layout.unscheduled.length > 0 ? (
              <div className="tmv-cal-undated">
                <div className="tmv-cal-undated-head">
                  <span className="tmv-calendar-date">未排期记录</span>
                  <span className="tmv-count-pill tabular-nums">
                    {layout.unscheduled.length}
                  </span>
                </div>
                <div className="tmv-cal-undated-list">
                  {layout.unscheduled.map((rec) => (
                    <button
                      key={rec.id}
                      type="button"
                      className="tmv-inline-tag"
                      onClick={() => onOpenRecord(rec)}
                    >
                      {getRecordTitle(rec, fields, memberNameMap)}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
