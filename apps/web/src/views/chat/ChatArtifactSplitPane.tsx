import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  Table2,
  X,
  XCircle,
} from 'lucide-react';
import { getKbDocument, getTable, queryTableRecords } from '../../api/endpoints';
import type {
  DocumentDetail,
  DocumentId,
  TableDetail,
  TableId,
  TableRecordView,
} from '../../api/types';
import { DiffPatchArtifactCard } from '../../components/DiffPatchArtifactCard';
import { MarkdownText } from './MarkdownText';
import type { DiffDecisionStatus, SplitPaneArtifact } from './types';

type PreviewFetchState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'doc_ready'; readonly doc: DocumentDetail }
  | {
      readonly kind: 'table_ready';
      readonly table: TableDetail;
      readonly records: readonly TableRecordView[];
    }
  | { readonly kind: 'error'; readonly message: string };

export interface ChatArtifactSplitPaneProps {
  readonly artifact: SplitPaneArtifact | null;
  readonly diffDecisions: Readonly<Record<string, DiffDecisionStatus>>;
  readonly onDecideDiff: (diffId: string, decision: 'accepted' | 'rejected') => void;
  readonly onOpenDocument?: (documentId: DocumentId) => void;
  readonly onOpenTable?: (tableId: TableId) => void;
  readonly onClose: () => void;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value || '—';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function ChatArtifactSplitPane({
  artifact,
  diffDecisions,
  onDecideDiff,
  onOpenDocument,
  onOpenTable,
  onClose,
}: ChatArtifactSplitPaneProps) {
  const [fetchState, setFetchState] = useState<PreviewFetchState>({ kind: 'idle' });
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied'>('idle');

  useEffect(() => {
    setCopyStatus('idle');
    if (!artifact) {
      setFetchState({ kind: 'idle' });
      return;
    }

    if (artifact.kind === 'document' && artifact.documentId) {
      const controller = new AbortController();
      setFetchState({ kind: 'loading' });
      getKbDocument(artifact.documentId, controller.signal)
        .then((doc) => {
          if (!controller.signal.aborted) {
            setFetchState({ kind: 'doc_ready', doc });
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            console.warn('[ChatArtifactSplitPane] Failed to load KB document:', err);
            setFetchState({ kind: 'error', message: '暂无法拉取远程全文，已展示本地摘要内容。' });
          }
        });
      return () => controller.abort();
    }

    if (artifact.kind === 'table' && artifact.tableId) {
      const controller = new AbortController();
      setFetchState({ kind: 'loading' });
      Promise.all([
        getTable(artifact.tableId, controller.signal),
        queryTableRecords(artifact.tableId, { limit: 20 }, controller.signal),
      ])
        .then(([table, res]) => {
          if (!controller.signal.aborted) {
            setFetchState({
              kind: 'table_ready',
              table,
              records: res.records ?? [],
            });
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            console.warn('[ChatArtifactSplitPane] Failed to load table records:', err);
            setFetchState({ kind: 'error', message: '暂无法拉取数据表实时记录，请点击右上角前往数据表视图查看。' });
          }
        });
      return () => controller.abort();
    }

    setFetchState({ kind: 'idle' });
  }, [artifact]);

  useEffect(() => {
    if (!artifact) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [artifact, onClose]);

  if (!artifact) return null;

  const title =
    artifact.kind === 'diff'
      ? artifact.path
      : fetchState.kind === 'doc_ready'
        ? fetchState.doc.title || artifact.title
        : fetchState.kind === 'table_ready'
          ? fetchState.table.table.name || artifact.title
          : artifact.title;

  const kindLabel =
    artifact.kind === 'diff'
      ? '代码变更'
      : artifact.kind === 'table'
        ? '数据表'
        : artifact.kind === 'code'
          ? artifact.language || '代码'
          : '页面预览';

  const diffStatus: DiffDecisionStatus =
    artifact.kind === 'diff' ? (diffDecisions[artifact.id] ?? 'pending') : 'pending';

  const handleCopyContent = async () => {
    let text = '';
    if (artifact.kind === 'diff') {
      text = artifact.diff;
    } else if (artifact.kind === 'code') {
      text = artifact.code;
    } else if (fetchState.kind === 'doc_ready') {
      text = fetchState.doc.content_md || '';
    } else if (artifact.kind === 'document') {
      text = artifact.fallbackContent || artifact.uri || '';
    } else if (artifact.kind === 'table') {
      text = artifact.uri || artifact.title;
    }
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus('copied');
      window.setTimeout(() => setCopyStatus('idle'), 1500);
    } catch (err) {
      console.warn('[ChatArtifactSplitPane] Failed to copy preview content:', err);
    }
  };

  return (
    <aside
      className="chat-split-pane"
      aria-label={`右侧预览：${title}`}
    >
      <header className="chat-split-pane-header">
        <div className="chat-split-pane-title-group">
          <span className="chat-split-pane-icon" aria-hidden="true">
            {artifact.kind === 'diff' || artifact.kind === 'code' ? (
              <FileCode2 size={14} strokeWidth={1.75} />
            ) : artifact.kind === 'table' ? (
              <Table2 size={14} strokeWidth={1.75} />
            ) : (
              <FileText size={14} strokeWidth={1.75} />
            )}
          </span>
          <span className="chat-split-pane-title truncate" title={title}>
            {title}
          </span>
          <span className="chat-split-pane-badge">{kindLabel}</span>
        </div>

        <div className="chat-split-pane-actions">
          <button
            type="button"
            className="chat-split-pane-icon-btn"
            onClick={() => void handleCopyContent()}
            aria-label={copyStatus === 'copied' ? '已复制' : '复制内容'}
            title={copyStatus === 'copied' ? '已复制' : '复制内容'}
          >
            {copyStatus === 'copied' ? (
              <Check size={13} strokeWidth={2} />
            ) : (
              <Copy size={13} strokeWidth={1.75} />
            )}
          </button>

          {artifact.kind === 'document' && artifact.documentId && onOpenDocument ? (
            <button
              type="button"
              className="chat-split-pane-icon-btn"
              onClick={() => onOpenDocument(artifact.documentId as DocumentId)}
              aria-label="在知识库中打开"
              title="在知识库中打开"
            >
              <ExternalLink size={13} strokeWidth={1.75} />
            </button>
          ) : null}

          {artifact.kind === 'table' && onOpenTable ? (
            <button
              type="button"
              className="chat-split-pane-icon-btn"
              onClick={() => onOpenTable(artifact.tableId)}
              aria-label="在数据表中打开"
              title="在数据表中打开"
            >
              <ExternalLink size={13} strokeWidth={1.75} />
            </button>
          ) : null}

          <button
            type="button"
            className="chat-split-pane-icon-btn"
            onClick={onClose}
            aria-label="关闭分屏预览"
            title="关闭 (Esc)"
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      </header>

      {'uri' in artifact && artifact.uri ? (
        <div className="chat-split-pane-uri truncate selectable" title={artifact.uri}>
          {artifact.uri}
        </div>
      ) : null}

      <div className="chat-split-pane-body">
        {fetchState.kind === 'loading' ? (
          <div className="chat-status-hint" role="status">
            正在加载实时预览…
          </div>
        ) : null}

        {fetchState.kind === 'error' ? (
          <div className="chat-split-pane-notice" role="status">
            {fetchState.message}
          </div>
        ) : null}

        {artifact.kind === 'diff' ? (
          <div className="chat-split-pane-diff-wrap">
            <DiffPatchArtifactCard
              path={artifact.path}
              diff={artifact.diff}
              worktreeId={artifact.worktreeId}
              language={artifact.language}
              defaultCollapsed={false}
              collapseThreshold={400}
            />
          </div>
        ) : null}

        {artifact.kind === 'code' ? (
          <pre className="chat-split-pane-code selectable">
            <code>{artifact.code}</code>
          </pre>
        ) : null}

        {artifact.kind === 'document' ? (
          <div className="chat-split-pane-doc selectable">
            {fetchState.kind === 'doc_ready' ? (
              fetchState.doc.content_md ? (
                <MarkdownText content={fetchState.doc.content_md} />
              ) : (
                <p className="chat-text">该文档暂无可预览的正文内容。</p>
              )
            ) : fetchState.kind !== 'loading' ? (
              artifact.fallbackContent ? (
                <MarkdownText content={artifact.fallbackContent} />
              ) : (
                <p className="chat-text">暂无本地摘要内容。</p>
              )
            ) : null}
          </div>
        ) : null}

        {artifact.kind === 'table' && fetchState.kind === 'table_ready' ? (
          <div className="chat-split-pane-table-wrap">
            {fetchState.table.fields.length === 0 ? (
              <div className="chat-status-hint">该数据表暂无字段定义</div>
            ) : (
              <table className="md-table">
                <thead>
                  <tr>
                    {fetchState.table.fields.slice(0, 6).map((field) => (
                      <th key={field.id}>{field.name}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {fetchState.records.length === 0 ? (
                    <tr>
                      <td colSpan={Math.min(6, fetchState.table.fields.length)}>
                        暂无记录
                      </td>
                    </tr>
                  ) : (
                    fetchState.records.map((rec) => (
                      <tr key={rec.id}>
                        {fetchState.table.fields.slice(0, 6).map((field) => (
                          <td key={field.id}>
                            {formatCellValue(rec.data?.[field.key])}
                          </td>
                        ))}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        ) : null}
      </div>

      {artifact.kind === 'diff' ? (
        <footer className="chat-split-pane-footer">
          {diffStatus === 'pending' ? (
            <div className="chat-split-pane-diff-actions">
              <button
                type="button"
                className="chat-approval-btn-reject"
                onClick={() => onDecideDiff(artifact.id, 'rejected')}
              >
                <XCircle size={13} strokeWidth={1.85} />
                <span>拒绝变更</span>
              </button>
              <button
                type="button"
                className="chat-approval-btn-approve"
                onClick={() => onDecideDiff(artifact.id, 'accepted')}
              >
                <Check size={13} strokeWidth={2} />
                <span>接受变更</span>
              </button>
            </div>
          ) : (
            <div
              className={`chat-split-pane-diff-settled is-${diffStatus}`}
              role="status"
            >
              <span>
                {diffStatus === 'accepted'
                  ? '已记录审计：接受变更'
                  : '已记录审计：拒绝变更'}
              </span>
              <button
                type="button"
                className="chat-approval-link"
                title="仅更新当前分屏审阅标记，不会重复创建审批审计单"
                onClick={() =>
                  onDecideDiff(
                    artifact.id,
                    diffStatus === 'accepted' ? 'rejected' : 'accepted',
                  )
                }
              >
                {diffStatus === 'accepted' ? '改回拒绝' : '改回接受'}
              </button>
            </div>
          )}
        </footer>
      ) : null}
    </aside>
  );
}
