import { useMemo } from 'react';
import { Image as ImageIcon, LayoutGrid } from 'lucide-react';
import type { TableFieldView, TableRecordView } from '../../api/types';
import {
  extractCoverUrl,
  formatCellDisplay,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface TableGalleryViewProps {
  fields: TableFieldView[];
  records: TableRecordView[];
  memberNameMap: ReadonlyMap<string, string>;
  coverField: string;
  onChangeCoverField: (fieldKey: string) => void;
  onOpenRecord: (record: TableRecordView) => void;
}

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

function stripSnippet(md?: string): string {
  if (!md) return '';
  return md
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`~>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function TableGalleryView({
  fields,
  records,
  memberNameMap,
  coverField,
  onChangeCoverField,
  onOpenRecord,
}: TableGalleryViewProps) {
  const coverCandidateFields = useMemo(
    () =>
      fields.filter((f) => {
        const strong = resolveStrongFieldType(f);
        return strong === 'attachment' || strong === 'url' || strong === 'text';
      }),
    [fields],
  );

  const effectiveCoverKey =
    coverField ||
    fields.find((f) => resolveStrongFieldType(f) === 'attachment')?.key ||
    fields.find((f) => resolveStrongFieldType(f) === 'url')?.key ||
    '';
  const firstTextKey = fields.find((f) => resolveStrongFieldType(f) === 'text')?.key;
  const galleryFields = fields
    .filter((f) => f.key !== firstTextKey && f.key !== effectiveCoverKey)
    .slice(0, 4);

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <LayoutGrid size={13} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-subbar-hint tabular-nums">
            共 {records.length} 张卡片
          </span>
        </div>

        <div className="tmv-subbar-left">
          <ImageIcon size={13} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-subbar-label">封面字段</span>
          <Select
            className="tmv-subbar-select"
            ariaLabel="画廊封面字段"
            value={effectiveCoverKey}
            onChange={onChangeCoverField}
            options={[
              { value: '', label: '无封面图' },
              ...coverCandidateFields.map((f) => ({ value: f.key, label: f.name })),
            ]}
          />
        </div>
      </div>

      {records.length === 0 ? (
        <div className="tmv-empty">暂无记录，点击右上角「新增记录」添加数据</div>
      ) : (
        <div className="tmv-scroll">
          <div className="tmv-gallery-wrap" role="region" aria-label="画廊视图">
            <div className="tmv-gallery-grid">
              {records.map((rec) => {
                const title = getRecordTitle(rec, fields, memberNameMap);
                const snippet = stripSnippet(rec.body_markdown);
                const coverUrl = effectiveCoverKey
                  ? extractCoverUrl(rec.data[effectiveCoverKey])
                  : null;
                return (
                  <button
                    key={rec.id}
                    type="button"
                    className="tmv-gallery-card press"
                    onClick={() => onOpenRecord(rec)}
                  >
                    {coverUrl ? (
                      <div className="tmv-gallery-cover">
                        <img
                          src={coverUrl}
                          alt={title}
                          loading="lazy"
                          className="tmv-gallery-cover-img"
                        />
                      </div>
                    ) : null}
                    <div className="tmv-gallery-body">
                      <span className="tmv-gallery-title">{title}</span>
                      {snippet ? (
                        <span className="tmv-gallery-snippet">{snippet}</span>
                      ) : (
                        <span className="tmv-gallery-snippet is-empty">
                          点击展开行即页面…
                        </span>
                      )}
                      {galleryFields.length > 0 ? (
                        <div className="tmv-gallery-meta">
                          {galleryFields.map((f) => {
                            const formatted = formatCellDisplay(f, rec.data[f.key], memberNameMap);
                            if (!formatted) return null;
                            return (
                              <span key={f.id} className="tmv-card-prop">
                                <span className="tmv-card-prop-label">{f.name}</span>
                                <span className="tmv-card-prop-val tabular-nums">{formatted}</span>
                              </span>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
