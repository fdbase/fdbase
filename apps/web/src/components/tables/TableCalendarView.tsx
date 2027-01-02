import { useMemo, useState } from 'react';
import { Calendar as CalendarIcon, CalendarPlus, ChevronLeft, ChevronRight } from 'lucide-react';
import { projectTableToCalendar } from '../../api/calendar';
import { humanizeApiError } from '../../api/client';
import type { TableFieldView, TableRecordView, TableSummary } from '../../api/types';
import {
  buildCalendarMonthGrid,
  formatCellDisplay,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface TableCalendarViewProps {
  table?: TableSummary;
  fields: TableFieldView[];
  records: TableRecordView[];
  memberNameMap: ReadonlyMap<string, string>;
  dateField: string;
  onChangeDateField: (fieldKey: string) => void;
  onOpenRecord: (record: TableRecordView) => void;
  onNotify?: (msg: string) => void;
  onError?: (msg: string) => void;
}

const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'];

function getRecordTitle(
  record: TableRecordView,
  fields: TableFieldView[],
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

export function TableCalendarView({
  table,
  fields,
  records,
  memberNameMap,
  dateField,
  onChangeDateField,
  onOpenRecord,
  onNotify,
  onError,
}: TableCalendarViewProps) {
  const [monthCursor, setMonthCursor] = useState<{ year: number; month: number }>(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const [projecting, setProjecting] = useState(false);
  const [projectNotice, setProjectNotice] = useState<string | null>(null);

  const dateFields = useMemo(
    () =>
      fields.filter((f) => {
        const strong = resolveStrongFieldType(f);
        return strong === 'date' || strong === 'date_range';
      }),
    [fields],
  );

  const calendarGrid = useMemo(
    () =>
      buildCalendarMonthGrid(
        monthCursor.year,
        monthCursor.month,
        fields,
        records,
        dateField || null,
      ),
    [dateField, fields, monthCursor.month, monthCursor.year, records],
  );

  const goPrevMonth = () => {
    setMonthCursor((prev) =>
      prev.month === 0
        ? { year: prev.year - 1, month: 11 }
        : { year: prev.year, month: prev.month - 1 },
    );
  };

  const goNextMonth = () => {
    setMonthCursor((prev) =>
      prev.month === 11
        ? { year: prev.year + 1, month: 0 }
        : { year: prev.year, month: prev.month + 1 },
    );
  };

  const goToday = () => {
    const now = new Date();
    setMonthCursor({ year: now.getFullYear(), month: now.getMonth() });
  };

  const activeDateField = calendarGrid.dateField;

  const handleProjectToCalendar = async () => {
    if (!table || !activeDateField) {
      const msg = '请先选择有效的日期列后再投影到日历';
      setProjectNotice(msg);
      onError?.(msg);
      return;
    }
    const titleField =
      fields.find((f) => resolveStrongFieldType(f) === 'text') ?? fields[0];
    setProjecting(true);
    setProjectNotice(null);
    try {
      const res = await projectTableToCalendar(table.id, {
        space_id: table.space_id,
        date_field_key: activeDateField.key,
        title_field_key: titleField?.key,
        enabled: true,
      });
      const msg = `已投影 ${res.projected_count} 条记录到全局日历`;
      setProjectNotice(msg);
      onNotify?.(msg);
    } catch (err) {
      const msg = humanizeApiError(err);
      setProjectNotice(msg);
      onError?.(msg);
    } finally {
      setProjecting(false);
    }
  };

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <CalendarIcon size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-cal-month-title tabular-nums">
            {monthCursor.year} 年 {monthCursor.month + 1} 月
          </span>
          <div className="tmv-cal-nav-group">
            <button
              type="button"
              className="tables-btn-secondary"
              aria-label="上个月"
              onClick={goPrevMonth}
            >
              <ChevronLeft size={13} strokeWidth={1.85} />
            </button>
            <button type="button" className="tables-btn-secondary" onClick={goToday}>
              今天
            </button>
            <button
              type="button"
              className="tables-btn-secondary"
              aria-label="下个月"
              onClick={goNextMonth}
            >
              <ChevronRight size={13} strokeWidth={1.85} />
            </button>
          </div>
        </div>

        <div className="tmv-subbar-left">
          <span className="tmv-subbar-label">日期字段</span>
          <Select
            className="tmv-subbar-select"
            ariaLabel="日历日期字段"
            value={calendarGrid.dateField?.key ?? ''}
            onChange={onChangeDateField}
            options={[
              { value: '', label: '默认（更新时间）' },
              ...dateFields.map((f) => ({ value: f.key, label: f.name })),
            ]}
          />
          {table ? (
            <button
              type="button"
              className="tables-btn-secondary"
              data-testid="tables-calendar-project-btn"
              disabled={projecting || !activeDateField}
              title={activeDateField ? '将此多维表的日期记录只读投影到全局日历' : '缺少日期列，无法投影'}
              onClick={() => void handleProjectToCalendar()}
            >
              <CalendarPlus size={13} strokeWidth={1.75} />
              <span>{projecting ? '投影中…' : '投影到日历'}</span>
            </button>
          ) : null}
          {!onNotify && projectNotice ? (
            <span className="tmv-subbar-hint" role="status">
              {projectNotice}
            </span>
          ) : null}
        </div>
      </div>

      <div className="tmv-scroll tmv-cal-scroll">
        <div className="tmv-cal-layout" role="region" aria-label="月历视图">
          <div className="tmv-cal-weekdays">
            {WEEKDAY_LABELS.map((day) => (
              <div key={day} className="tmv-cal-weekday">
                周{day}
              </div>
            ))}
          </div>

          <div className="tmv-cal-grid">
            {calendarGrid.cells.map((cell) => (
              <div
                key={cell.isoDate}
                className={`tmv-cal-cell${cell.inCurrentMonth ? '' : ' is-outside'}${cell.isToday ? ' is-today' : ''}`}
              >
                <div className="tmv-cal-cell-head">
                  <span
                    className={`tmv-cal-day-num tabular-nums${cell.isToday ? ' is-today' : ''}`}
                  >
                    {cell.dayNumber}
                  </span>
                  {cell.items.length > 0 ? (
                    <span className="tmv-cal-day-count tabular-nums">
                      {cell.items.length}
                    </span>
                  ) : null}
                </div>

                <div className="tmv-cal-cell-items">
                  {cell.items.slice(0, 3).map((entry) => {
                    const title = getRecordTitle(entry.record, fields, memberNameMap);
                    return (
                      <button
                        key={`${cell.isoDate}-${entry.record.id}`}
                        type="button"
                        className={`tmv-cal-event${entry.isMultiDay ? ' is-multiday' : ''}`}
                        title={entry.spanLabel ? `${title} (${entry.spanLabel})` : title}
                        onClick={() => onOpenRecord(entry.record)}
                      >
                        <span className="tmv-cal-event-title">{title}</span>
                      </button>
                    );
                  })}
                  {cell.items.length > 3 ? (
                    <span className="tmv-cal-more tabular-nums">
                      +{cell.items.length - 3} 项
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          {calendarGrid.undated.length > 0 ? (
            <section className="tmv-cal-undated" aria-label="未排期记录">
              <header className="tmv-cal-undated-head">
                <span className="tmv-calendar-date">未排期</span>
                <span className="tmv-count-pill tabular-nums">
                  {calendarGrid.undated.length}
                </span>
              </header>
              <div className="tmv-cal-undated-list">
                {calendarGrid.undated.map((rec) => (
                  <button
                    key={rec.id}
                    type="button"
                    className="tmv-inline-tag press"
                    onClick={() => onOpenRecord(rec)}
                  >
                    {getRecordTitle(rec, fields, memberNameMap)}
                  </button>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
