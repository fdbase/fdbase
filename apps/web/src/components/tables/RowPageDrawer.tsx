import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AppWindow,
  Check,
  Copy,
  Download,
  Eye,
  PanelRight,
  Pencil,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import {
  ApiRequestError,
  getRecordMarkdown,
  humanizeApiError,
} from '../../api/client';
import type {
  RecordMarkdownProjection,
  SpaceMemberSummary,
  TableFieldView,
  TableRecordView,
  TableSummary,
} from '../../api/types';
import {
  buildRecordFdbUri,
  buildRecordMarkdownProjection,
  formatCellDisplay,
  isImeEvent,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import type { RowViewMode } from '../../hooks/useTables';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog, Sheet } from '../../primitives';
import { MarkdownText } from '../../views/chat/MarkdownText';
import { StrongFieldIcon, TableFieldControl } from './TableFieldWidgets';
import './row-page-drawer.css';

export interface RowPageDrawerProps {
  open: boolean;
  mode: RowViewMode;
  onChangeMode: (mode: RowViewMode) => void;
  onOpenChange: (open: boolean) => void;
  table: TableSummary;
  fields: TableFieldView[];
  record: TableRecordView | null;
  draft: Record<string, unknown>;
  bodyMarkdown: string;
  phase: 'idle' | 'saving' | 'deleting';
  error: string | null;
  spaceMembers: SpaceMemberSummary[];
  memberNameMap: ReadonlyMap<string, string>;
  onChangeField: (fieldKey: string, nextVal: unknown) => void;
  onChangeBodyMarkdown: (nextMd: string) => void;
  onTriggerButton?: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onAiFillCell?: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onSave: (e: FormEvent<HTMLFormElement>) => void;
  onDelete: () => void;
}

type EditorMode = 'edit' | 'preview';
type ActionNotice =
  | { kind: 'idle' }
  | { kind: 'copied' }
  | { kind: 'downloaded' }
  | { kind: 'error'; message: string };

function getRecordHeading(
  record: TableRecordView | null,
  draft: Record<string, unknown>,
  fields: TableFieldView[],
  memberNameMap: ReadonlyMap<string, string>,
): string {
  if (!record) return '行即页面';
  const firstText = fields.find((f) => resolveStrongFieldType(f) === 'text');
  if (firstText) {
    const val = formatCellDisplay(
      firstText,
      draft[firstText.key] ?? record.data[firstText.key],
      memberNameMap,
    ).trim();
    if (val) return val;
  }
  return `记录 ${record.id.slice(0, 8)}`;
}

export function RowPageDrawer({
  open,
  mode,
  onChangeMode,
  onOpenChange,
  table,
  fields,
  record,
  draft,
  bodyMarkdown,
  phase,
  error,
  spaceMembers,
  memberNameMap,
  onChangeField,
  onChangeBodyMarkdown,
  onTriggerButton,
  onAiFillCell,
  onSave,
  onDelete,
}: RowPageDrawerProps) {
  const [editorMode, setEditorMode] = useState<EditorMode>('edit');
  const [notice, setNotice] = useState<ActionNotice>({ kind: 'idle' });
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const composingRef = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    if (!open) {
      setEditorMode('edit');
      setNotice({ kind: 'idle' });
      setDeleteConfirmOpen(false);
    }
  }, [open, record?.id]);

  useEffect(() => {
    if (notice.kind !== 'copied' && notice.kind !== 'downloaded') return;
    const timer = window.setTimeout(() => setNotice({ kind: 'idle' }), 2000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const resolveMarkdownProjection =
    useCallback(async (): Promise<RecordMarkdownProjection | null> => {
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
        setNotice({
          kind: 'error',
          message: `远端投影获取失败，已回退本地生成：${humanizeApiError(err)}`,
        });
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
      setNotice({ kind: 'error', message: '无法写入剪贴板，请使用「下载 .md」。' });
    }
  }, [resolveMarkdownProjection]);

  const handleDownloadMarkdown = useCallback(async () => {
    const projection = await resolveMarkdownProjection();
    if (!projection) return;
    const blob = new Blob([projection.markdown], { type: 'text/markdown;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = projection.filename.endsWith('.md') ? projection.filename : `${projection.filename}.md`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setNotice({ kind: 'downloaded' });
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
  }, [resolveMarkdownProjection]);

  const isBusy = phase !== 'idle';
  const heading = getRecordHeading(record, draft, fields, memberNameMap);
  const fdbUri = record ? buildRecordFdbUri(table, record) : '';

  const formContent = record ? (
    <form
      ref={formRef}
      onSubmit={onSave}
      onKeyDown={guardFormImeEnter}
      className="rpd-form"
    >
      {/* Unified Obsidian Markdown Projection & Mode Switch Toolbar */}
      <div className="rpd-obsidian-bar">
        <span className="rpd-uri-label" title={fdbUri}>
          {fdbUri}
        </span>
        <div className="rpd-obsidian-actions">
          <button
            type="button"
            className="rpd-action-btn"
            onClick={() => onChangeMode(mode === 'peek' ? 'modal' : 'peek')}
            title={mode === 'peek' ? '切换为居中弹窗' : '切换为侧栏抽屉'}
          >
            {mode === 'peek' ? (
              <AppWindow size={12} strokeWidth={1.8} />
            ) : (
              <PanelRight size={12} strokeWidth={1.8} />
            )}
            <span>{mode === 'peek' ? '居中弹窗' : '侧栏抽屉'}</span>
          </button>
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
            <span>{notice.kind === 'copied' ? '已复制' : '复制 Markdown'}</span>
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
            <span>{notice.kind === 'downloaded' ? '已下载' : '下载 .md'}</span>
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
        <div
          className={
            mode === 'modal' ? 'rpd-props-list is-two-col' : 'rpd-props-list'
          }
        >
          {fields.map((field) => (
            <div key={field.id} className="rpd-prop-row">
              <span className="rpd-prop-label">
                <StrongFieldIcon field={field} />
                <span>{field.name}</span>
                {field.required ? (
                  <span className="rpd-required">*</span>
                ) : null}
              </span>
              <div className="rpd-prop-control">
                <TableFieldControl
                  field={field}
                  value={draft[field.key]}
                  onChange={(nextVal) => onChangeField(field.key, nextVal)}
                  composingRef={composingRef}
                  disabled={isBusy}
                  variant="drawer"
                  spaceId={table.space_id}
                  spaceMembers={spaceMembers}
                  memberNameMap={memberNameMap}
                  onTriggerButton={onTriggerButton ? () => onTriggerButton(record, field) : undefined}
                  onAiFill={onAiFillCell ? () => onAiFillCell(record, field) : undefined}
                  onSubmitShortcut={() => formRef.current?.requestSubmit()}
                />
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Row-as-Page Markdown Body (Identical Edit & Preview in Both Modes) */}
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
              if (isImeEvent(e, composingRef)) return;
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
          onClick={() => setDeleteConfirmOpen(true)}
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
          <button type="submit" className="rpd-btn-primary" disabled={isBusy}>
            <Save size={13} strokeWidth={1.85} />
            <span>{phase === 'saving' ? '保存中…' : '保存页面'}</span>
          </button>
        </div>
      </div>
    </form>
  ) : null;

  return (
    <>
      {mode === 'peek' ? (
        <Sheet
          side="right"
          open={open}
          onOpenChange={onOpenChange}
          title={heading}
          description={`${table.name} · 行即页面`}
          className="rpd-sheet"
        >
          {formContent}
        </Sheet>
      ) : (
        <Dialog.Root open={open} onOpenChange={onOpenChange}>
          <Dialog.Portal>
            <Dialog.Backdrop className="roster-dialog-backdrop" />
            <Dialog.Popup className="roster-dialog-popup rpd-modal-popup">
              <div className="roster-dialog-header">
                <div className="rpd-modal-title-group">
                  <Dialog.Title className="roster-dialog-title">
                    {heading}
                  </Dialog.Title>
                  <Dialog.Description className="rpd-modal-subtitle">
                    {table.name} · 行即页面
                  </Dialog.Description>
                </div>
                <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                  <X size={16} strokeWidth={1.75} />
                </Dialog.Close>
              </div>
              <div className="rpd-modal-body">{formContent}</div>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}

      {/* Non-native Delete Confirmation Dialog */}
      <Dialog.Root open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                删除记录
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <div className="roster-dialog-body">
              <Dialog.Description className="roster-dialog-desc">
                确定删除记录「{heading}」吗？删除后数据及行正文将无法恢复。
              </Dialog.Description>
            </div>
            <div className="roster-dialog-footer">
              <Dialog.Close
                className="roster-dialog-btn"
                disabled={phase === 'deleting'}
              >
                取消
              </Dialog.Close>
              <button
                type="button"
                className="roster-dialog-btn is-danger"
                disabled={phase === 'deleting'}
                onClick={() => {
                  setDeleteConfirmOpen(false);
                  onDelete();
                }}
              >
                {phase === 'deleting' ? '删除中…' : '确认删除'}
              </button>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
