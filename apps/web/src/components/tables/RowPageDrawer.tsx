import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Calendar,
  Check,
  CheckSquare,
  CircleDot,
  Copy,
  Download,
  Eye,
  Hash,
  Link2,
  Mail,
  Pencil,
  Save,
  Tags,
  Trash2,
  Type,
} from 'lucide-react';
import { ApiRequestError, getRecordMarkdown } from '../../api/client';
import type {
  FieldType,
  RecordMarkdownProjection,
  TableFieldView,
  TableRecordView,
  TableSummary,
} from '../../api/types';
import {
  buildRecordMarkdownProjection,
  getFieldChoices,
  parseChoicesInput,
} from '../../hooks/useTables';
import { Select, Sheet } from '../../primitives';
import { guardFormImeEnter } from '../../lib/ime';
import { MarkdownText } from '../../views/chat/MarkdownText';
import './row-page-drawer.css';

export interface RowPageDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  table: TableSummary;
  fields: TableFieldView[];
  record: TableRecordView | null;
  draft: Record<string, unknown>;
  bodyMarkdown: string;
  phase: 'idle' | 'saving' | 'deleting';
  error: string | null;
  onChangeField: (fieldKey: string, nextVal: unknown) => void;
  onChangeBodyMarkdown: (nextMd: string) => void;
  onSave: (e: FormEvent<HTMLFormElement>) => void;
  onDelete: () => void;
}

type EditorMode = 'edit' | 'preview';
type ActionNotice =
  | { kind: 'idle' }
  | { kind: 'copied' }
  | { kind: 'downloaded' }
  | { kind: 'error'; message: string };

function renderFieldTypeIcon(type: FieldType): ReactNode {
  switch (type) {
    case 'text':
      return <Type size={13} strokeWidth={1.75} />;
    case 'number':
      return <Hash size={13} strokeWidth={1.75} />;
    case 'boolean':
      return <CheckSquare size={13} strokeWidth={1.75} />;
    case 'date':
      return <Calendar size={13} strokeWidth={1.75} />;
    case 'select':
      return <CircleDot size={13} strokeWidth={1.75} />;
    case 'multi_select':
      return <Tags size={13} strokeWidth={1.75} />;
    case 'url':
      return <Link2 size={13} strokeWidth={1.75} />;
    case 'email':
      return <Mail size={13} strokeWidth={1.75} />;
  }
}

function getRecordHeading(
  record: TableRecordView | null,
  draft: Record<string, unknown>,
  fields: TableFieldView[],
): string {
  if (!record) return '行即页面';
  const firstText = fields.find((f) => f.field_type === 'text');
  if (firstText) {
    const val = draft[firstText.key] ?? record.data[firstText.key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return `记录 ${record.id.slice(0, 8)}`;
}

export function RowPageDrawer({
  open,
  onOpenChange,
  table,
  fields,
  record,
  draft,
  bodyMarkdown,
  phase,
  error,
  onChangeField,
  onChangeBodyMarkdown,
  onSave,
  onDelete,
}: RowPageDrawerProps) {
  const [editorMode, setEditorMode] = useState<EditorMode>('edit');
  const [notice, setNotice] = useState<ActionNotice>({ kind: 'idle' });
  const composingRef = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    if (!open) {
      setEditorMode('edit');
      setNotice({ kind: 'idle' });
    }
  }, [open, record?.id]);

  useEffect(() => {
    if (notice.kind !== 'copied' && notice.kind !== 'downloaded') return;
    const timer = window.setTimeout(() => setNotice({ kind: 'idle' }), 2000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const resolveMarkdownProjection = useCallback(async (): Promise<RecordMarkdownProjection | null> => {
    if (!record) return null;
    const localProjection = buildRecordMarkdownProjection(table, fields, {
      ...record,
      data: draft,
      body_markdown: bodyMarkdown,
    });
    const isDirty =
      bodyMarkdown !== (record.body_markdown ?? '') ||
      JSON.stringify(draft) !== JSON.stringify(record.data);

    if (isDirty) {
      return localProjection;
    }

    try {
      return await getRecordMarkdown(table.id, record.id);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) {
        return localProjection;
      }
      return localProjection;
    }
  }, [bodyMarkdown, draft, fields, record, table]);

  const handleCopyMarkdown = useCallback(async () => {
    const projection = await resolveMarkdownProjection();
    if (!projection) return;
    try {
      await navigator.clipboard.writeText(projection.markdown);
      setNotice({ kind: 'copied' });
    } catch {
      setNotice({ kind: 'error', message: '无法写入剪贴板，请使用下载 .md。' });
    }
  }, [resolveMarkdownProjection]);

  const handleDownloadMarkdown = useCallback(async () => {
    const projection = await resolveMarkdownProjection();
    if (!projection) return;
    const blob = new Blob([projection.markdown], {
      type: 'text/markdown;charset=utf-8',
    });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = projection.filename.endsWith('.md')
        ? projection.filename
        : `${projection.filename}.md`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setNotice({ kind: 'downloaded' });
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
  }, [resolveMarkdownProjection]);

  const isBusy = phase !== 'idle';
  const heading = getRecordHeading(record, draft, fields);

  const renderControl = (field: TableFieldView): ReactNode => {
    const value = draft[field.key];
    if (field.field_type === 'boolean') {
      const checked = Boolean(value);
      return (
        <label className="rpd-checkbox-row">
          <input
            type="checkbox"
            checked={checked}
            disabled={isBusy}
            onChange={(e) => onChangeField(field.key, e.target.checked)}
          />
          <span>{checked ? '是' : '否'}</span>
        </label>
      );
    }

    if (field.field_type === 'select') {
      const choices = getFieldChoices(field);
      const current = typeof value === 'string' ? value : '';
      return (
        <Select
          ariaLabel={field.name}
          value={current}
          disabled={isBusy}
          onChange={(nextValue) => onChangeField(field.key, nextValue)}
          options={[
            { value: '', label: '（未选择）' },
            ...choices.map((c) => ({ value: c, label: c })),
          ]}
        />
      );
    }

    if (field.field_type === 'multi_select') {
      const choices = getFieldChoices(field);
      const selected = Array.isArray(value)
        ? value.filter((v): v is string => typeof v === 'string')
        : [];
      if (choices.length === 0) {
        return (
          <input
            type="text"
            className="rpd-input"
            value={selected.join(', ')}
            disabled={isBusy}
            placeholder="以逗号分隔多个标签"
            onChange={(e) =>
              onChangeField(field.key, parseChoicesInput(e.target.value))
            }
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
          />
        );
      }
      return (
        <div className="rpd-multiselect-grid">
          {choices.map((choice) => {
            const active = selected.includes(choice);
            return (
              <button
                key={choice}
                type="button"
                disabled={isBusy}
                className={`rpd-choice-chip${active ? ' is-selected' : ''}`}
                onClick={() => {
                  const next = active
                    ? selected.filter((item) => item !== choice)
                    : [...selected, choice];
                  onChangeField(field.key, next);
                }}
              >
                {active ? <Check size={12} strokeWidth={2.2} /> : null}
                <span>{choice}</span>
              </button>
            );
          })}
        </div>
      );
    }

    const inputType =
      field.field_type === 'number'
        ? 'number'
        : field.field_type === 'date'
          ? 'date'
          : field.field_type === 'email'
            ? 'email'
            : field.field_type === 'url'
              ? 'url'
              : 'text';

    return (
      <input
        type={inputType}
        step={field.field_type === 'number' ? 'any' : undefined}
        className="rpd-input"
        value={value === undefined || value === null ? '' : String(value)}
        disabled={isBusy}
        placeholder={
          field.field_type === 'url'
            ? 'https://example.com'
            : field.field_type === 'email'
              ? 'name@example.com'
              : `输入${field.name}`
        }
        onChange={(e) => onChangeField(field.key, e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) {
            return;
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            formRef.current?.requestSubmit();
          }
        }}
      />
    );
  };

  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={onOpenChange}
      title={heading}
      description={`${table.name} · 行即页面`}
      className="rpd-sheet"
    >
      {record ? (
        <form
          ref={formRef}
          onSubmit={onSave}
          onKeyDown={guardFormImeEnter}
          className="rpd-form"
        >
          {/* Obsidian Markdown Projection Toolbar */}
          <div className="rpd-obsidian-bar">
            <span className="rpd-uri-label">
              fdb://table/{table.slug}/{record.id.slice(0, 8)}
            </span>
            <div className="rpd-obsidian-actions">
              <button
                type="button"
                className="rpd-action-btn"
                onClick={() => void handleCopyMarkdown()}
              >
                {notice.kind === 'copied' ? (
                  <Check size={12} strokeWidth={2} />
                ) : (
                  <Copy size={12} strokeWidth={1.8} />
                )}
                <span>
                  {notice.kind === 'copied'
                    ? '已复制'
                    : '复制 Obsidian Markdown'}
                </span>
              </button>
              <button
                type="button"
                className="rpd-action-btn"
                onClick={() => void handleDownloadMarkdown()}
              >
                {notice.kind === 'downloaded' ? (
                  <Check size={12} strokeWidth={2} />
                ) : (
                  <Download size={12} strokeWidth={1.8} />
                )}
                <span>
                  {notice.kind === 'downloaded' ? '已下载' : '下载 .md'}
                </span>
              </button>
            </div>
          </div>

          {error ? (
            <div className="rpd-error" role="alert">
              {error}
            </div>
          ) : null}

          {notice.kind === 'error' ? (
            <div className="rpd-error" role="alert">
              {notice.message}
            </div>
          ) : null}

          {/* Structured Typed Properties */}
          <section className="rpd-props-section" aria-label="结构化属性">
            <h3 className="rpd-section-title">结构化字段</h3>
            <div className="rpd-props-list">
              {fields.map((field) => (
                <div key={field.id} className="rpd-prop-row">
                  <span className="rpd-prop-label">
                    {renderFieldTypeIcon(field.field_type)}
                    <span>{field.name}</span>
                    {field.required ? (
                      <span className="rpd-required">*</span>
                    ) : null}
                  </span>
                  <div className="rpd-prop-control">{renderControl(field)}</div>
                </div>
              ))}
            </div>
          </section>

          {/* Row-as-Page Markdown Body */}
          <section className="rpd-body-section" aria-label="页面正文">
            <div className="rpd-body-head">
              <h3 className="rpd-section-title">页面正文（Markdown）</h3>
              <div
                className="rpd-mode-switch"
                role="tablist"
                aria-label="正文模式切换"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorMode === 'edit'}
                  className={`rpd-mode-tab${editorMode === 'edit' ? ' is-active' : ''}`}
                  onClick={() => setEditorMode('edit')}
                >
                  <Pencil size={12} strokeWidth={1.8} />
                  <span>编辑</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorMode === 'preview'}
                  className={`rpd-mode-tab${editorMode === 'preview' ? ' is-active' : ''}`}
                  onClick={() => setEditorMode('preview')}
                >
                  <Eye size={12} strokeWidth={1.8} />
                  <span>预览</span>
                </button>
              </div>
            </div>

            {editorMode === 'edit' ? (
              <textarea
                className="rpd-markdown-editor"
                value={bodyMarkdown}
                disabled={isBusy}
                placeholder="使用 Markdown 撰写该记录的详细背景、会议纪要或上下文…（⌘/Ctrl + Enter 保存）"
                onChange={(e) => onChangeBodyMarkdown(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (
                    e.nativeEvent.isComposing ||
                    composingRef.current ||
                    e.keyCode === 229
                  ) {
                    return;
                  }
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    formRef.current?.requestSubmit();
                  }
                }}
              />
            ) : (
              <div className="rpd-markdown-preview selectable">
                {bodyMarkdown.trim().length > 0 ? (
                  <MarkdownText content={bodyMarkdown} />
                ) : (
                  <p className="rpd-preview-empty">暂无页面正文内容。</p>
                )}
              </div>
            )}
          </section>

          {/* Sticky Footer Actions */}
          <div className="rpd-footer">
            <button
              type="button"
              className="rpd-btn-danger"
              disabled={isBusy}
              onClick={onDelete}
            >
              <Trash2 size={13} strokeWidth={1.8} />
              <span>{phase === 'deleting' ? '删除中…' : '删除记录'}</span>
            </button>

            <div className="rpd-footer-right">
              <button
                type="button"
                className="rpd-btn-secondary"
                disabled={isBusy}
                onClick={() => onOpenChange(false)}
              >
                关闭
              </button>
              <button
                type="submit"
                className="rpd-btn-primary"
                disabled={isBusy}
              >
                <Save size={13} strokeWidth={1.85} />
                <span>{phase === 'saving' ? '保存中…' : '保存页面'}</span>
              </button>
            </div>
          </div>
        </form>
      ) : null}
    </Sheet>
  );
}
