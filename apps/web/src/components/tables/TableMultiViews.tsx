import { useMemo } from 'react';
import { Calendar as CalendarIcon, FileText, LayoutGrid } from 'lucide-react';
import type {
  TableFieldView,
  TableRecordView,
  TableViewKind,
} from '../../api/types';
import './table-multi-views.css';

export interface TableMultiViewsProps {
  viewKind: Exclude<TableViewKind, 'grid'>;
  fields: TableFieldView[];
  records: TableRecordView[];
  loading: boolean;
  onOpenRecord: (record: TableRecordView) => void;
}

function getRecordTitle(
  record: TableRecordView,
  fields: TableFieldView[],
): string {
  const firstText = fields.find((f) => f.field_type === 'text');
  if (firstText) {
    const val = record.data[firstText.key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  for (const field of fields) {
    const val = record.data[field.key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return `记录 ${record.id.slice(0, 8)}`;
}

function formatFieldValue(field: TableFieldView, raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return '';
  if (field.field_type === 'boolean') return raw ? '是' : '否';
  if (field.field_type === 'number' && typeof raw === 'number') {
    return raw.toLocaleString('zh-CN');
  }
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v)).filter(Boolean).join(' · ');
  }
  return String(raw);
}

function stripMarkdownSnippet(md?: string): string {
  if (!md) return '';
  return md
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`~>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function getSelectChoices(field: TableFieldView): string[] {
  const raw = field.options_json?.choices;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
}

function getSummaryFields(
  fields: TableFieldView[],
  excludeKey?: string,
  limit = 3,
): TableFieldView[] {
  const firstText = fields.find((f) => f.field_type === 'text');
  return fields
    .filter((f) => f.key !== firstText?.key && f.key !== excludeKey)
    .slice(0, limit);
}

export function TableMultiViews({
  viewKind,
  fields,
  records,
  loading,
  onOpenRecord,
}: TableMultiViewsProps) {
  const kanbanData = useMemo(() => {
    const groupField =
      fields.find((f) => f.field_type === 'select') ??
      fields.find((f) => f.field_type === 'text') ??
      null;

    const bucketMap = new Map<string, TableRecordView[]>();
    if (groupField && groupField.field_type === 'select') {
      for (const choice of getSelectChoices(groupField)) {
        bucketMap.set(choice, []);
      }
    }

    const unassigned: TableRecordView[] = [];
    for (const rec of records) {
      if (!groupField) {
        unassigned.push(rec);
        continue;
      }
      const raw = rec.data[groupField.key];
      const label =
        typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : '';
      if (!label) {
        unassigned.push(rec);
      } else {
        const list = bucketMap.get(label) ?? [];
        list.push(rec);
        bucketMap.set(label, list);
      }
    }

    const columns: Array<{ key: string; label: string; items: TableRecordView[] }> =
      Array.from(bucketMap.entries()).map(([label, items]) => ({
        key: label,
        label,
        items,
      }));

    if (unassigned.length > 0 || columns.length === 0) {
      columns.push({
        key: '__unassigned__',
        label: groupField ? '未分类' : '全部记录',
        items: unassigned,
      });
    }

    return { groupField, columns };
  }, [fields, records]);

  const calendarData = useMemo(() => {
    const dateField = fields.find((f) => f.field_type === 'date') ?? null;
    const datedMap = new Map<string, TableRecordView[]>();
    const undated: TableRecordView[] = [];

    for (const rec of records) {
      let dayKey = '';
      if (dateField) {
        const raw = rec.data[dateField.key];
        if (typeof raw === 'string' && raw.trim().length > 0) {
          dayKey = raw.trim().slice(0, 10);
        }
      } else if (rec.updated_at) {
        dayKey = rec.updated_at.slice(0, 10);
      }

      if (!dayKey) {
        undated.push(rec);
      } else {
        const list = datedMap.get(dayKey) ?? [];
        list.push(rec);
        datedMap.set(dayKey, list);
      }
    }

    const groups = Array.from(datedMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dateLabel, items]) => ({
        key: dateLabel,
        label: dateLabel,
        items,
      }));

    if (undated.length > 0) {
      groups.push({ key: '__undated__', label: '未排期', items: undated });
    }

    return { dateField, groups };
  }, [fields, records]);

  if (loading && records.length === 0) {
    return (
      <div className="tmv-empty" role="status">
        正在加载记录…
      </div>
    );
  }

  if (records.length === 0) {
    return (
      <div className="tmv-empty">
        暂无记录，点击右上角「+ 新增记录」或「导入」添加数据
      </div>
    );
  }

  if (viewKind === 'kanban') {
    const previewFields = getSummaryFields(
      fields,
      kanbanData.groupField?.key,
      3,
    );
    return (
      <div className="tmv-scroll tmv-kanban-scroll">
        <div className="tmv-kanban-board" role="region" aria-label="看板视图">
          {kanbanData.columns.map((col) => (
            <section key={col.key} className="tmv-kanban-col">
              <header className="tmv-kanban-col-head">
                <span className="tmv-kanban-col-title">{col.label}</span>
                <span className="tmv-count-pill tabular-nums">
                  {col.items.length}
                </span>
              </header>
              <div className="tmv-kanban-col-body">
                {col.items.length === 0 ? (
                  <div className="tmv-kanban-col-empty">暂无记录</div>
                ) : (
                  col.items.map((rec) => {
                    const title = getRecordTitle(rec, fields);
                    const snippet = stripMarkdownSnippet(rec.body_markdown);
                    return (
                      <button
                        key={rec.id}
                        type="button"
                        className="tmv-card press"
                        onClick={() => onOpenRecord(rec)}
                      >
                        <span className="tmv-card-title">{title}</span>
                        {previewFields.length > 0 ? (
                          <div className="tmv-card-props">
                            {previewFields.map((f) => {
                              const formatted = formatFieldValue(
                                f,
                                rec.data[f.key],
                              );
                              if (!formatted) return null;
                              return (
                                <span key={f.id} className="tmv-card-prop">
                                  <span className="tmv-card-prop-label">
                                    {f.name}
                                  </span>
                                  <span className="tmv-card-prop-val tabular-nums">
                                    {formatted}
                                  </span>
                                </span>
                              );
                            })}
                          </div>
                        ) : null}
                        {snippet ? (
                          <span className="tmv-card-snippet">
                            <FileText
                              size={11}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            <span>{snippet}</span>
                          </span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </section>
          ))}
        </div>
      </div>
    );
  }

  if (viewKind === 'calendar') {
    const previewFields = getSummaryFields(
      fields,
      calendarData.dateField?.key,
      3,
    );
    return (
      <div className="tmv-scroll">
        <div className="tmv-calendar-list" role="region" aria-label="日历视图">
          <div className="tmv-view-hint">
            <CalendarIcon size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>
              按「{calendarData.dateField ? calendarData.dateField.name : '更新时间'}」时间轴分组
            </span>
          </div>
          {calendarData.groups.map((group) => (
            <section key={group.key} className="tmv-calendar-group">
              <header className="tmv-calendar-group-head">
                <span className="tmv-calendar-date tabular-nums">
                  {group.label}
                </span>
                <span className="tmv-count-pill tabular-nums">
                  {group.items.length}
                </span>
              </header>
              <div className="tmv-calendar-cards">
                {group.items.map((rec) => {
                  const title = getRecordTitle(rec, fields);
                  const snippet = stripMarkdownSnippet(rec.body_markdown);
                  return (
                    <button
                      key={rec.id}
                      type="button"
                      className="tmv-calendar-row press"
                      onClick={() => onOpenRecord(rec)}
                    >
                      <span className="tmv-calendar-row-main">
                        <span className="tmv-card-title">{title}</span>
                        {snippet ? (
                          <span className="tmv-calendar-row-snippet">
                            {snippet}
                          </span>
                        ) : null}
                      </span>
                      <span className="tmv-calendar-row-tags">
                        {previewFields.map((f) => {
                          const formatted = formatFieldValue(
                            f,
                            rec.data[f.key],
                          );
                          if (!formatted) return null;
                          return (
                            <span
                              key={f.id}
                              className="tmv-inline-tag tabular-nums"
                            >
                              {formatted}
                            </span>
                          );
                        })}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
    );
  }

  // Gallery view
  const galleryFields = getSummaryFields(fields, undefined, 4);
  return (
    <div className="tmv-scroll">
      <div className="tmv-gallery-wrap" role="region" aria-label="画廊视图">
        <div className="tmv-view-hint">
          <LayoutGrid size={13} strokeWidth={1.75} aria-hidden="true" />
          <span className="tabular-nums">共 {records.length} 张卡片 · 点击卡片展开行即页面</span>
        </div>
        <div className="tmv-gallery-grid">
          {records.map((rec) => {
            const title = getRecordTitle(rec, fields);
            const snippet = stripMarkdownSnippet(rec.body_markdown);
            return (
              <button
                key={rec.id}
                type="button"
                className="tmv-gallery-card press"
                onClick={() => onOpenRecord(rec)}
              >
                <span className="tmv-gallery-title">{title}</span>
                {snippet ? (
                  <span className="tmv-gallery-snippet">{snippet}</span>
                ) : (
                  <span className="tmv-gallery-snippet is-empty">
                    点击编辑行正文（Markdown）…
                  </span>
                )}
                {galleryFields.length > 0 ? (
                  <div className="tmv-gallery-meta">
                    {galleryFields.map((f) => {
                      const formatted = formatFieldValue(f, rec.data[f.key]);
                      if (!formatted) return null;
                      return (
                        <span key={f.id} className="tmv-card-prop">
                          <span className="tmv-card-prop-label">{f.name}</span>
                          <span className="tmv-card-prop-val tabular-nums">
                            {formatted}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
