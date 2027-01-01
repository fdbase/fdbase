import { useEffect, useState } from 'react';
import { ExternalLink, FileText, Table2 } from 'lucide-react';
import {
  getKbDocument,
  getTable,
  listKbDocuments,
  listTables,
  queryTableRecords,
} from '../../api/endpoints';
import type {
  DocumentDetail,
  DocumentSummary,
  TableDetail,
  TableRecordView,
  TableSummary,
} from '../../api/types';
import { MarkdownText } from '../../views/chat/MarkdownText';
import { useSidePane } from './sidePaneStore';
import type { SidePaneTab } from './sidePaneTypes';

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

type DocLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'detail'; readonly doc: DocumentDetail }
  | { readonly kind: 'list'; readonly docs: readonly DocumentSummary[] }
  | { readonly kind: 'fallback'; readonly content: string }
  | { readonly kind: 'error'; readonly message: string };

export function SidePaneWorkspaceDocTab({ tab }: { readonly tab: SidePaneTab }) {
  const { activeSpaceId, navigation, openSidePaneTab } = useSidePane();
  const [state, setState] = useState<DocLoadState>({ kind: 'loading' });
  const documentId = tab.payload?.documentId;
  const fallbackContent = tab.payload?.fallbackContent;

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    if (documentId) {
      getKbDocument(documentId, controller.signal)
        .then((doc) => {
          if (!controller.signal.aborted) setState({ kind: 'detail', doc });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          if (fallbackContent) {
            setState({ kind: 'fallback', content: fallbackContent });
          } else {
            setState({
              kind: 'error',
              message: '暂无法拉取文档正文，请尝试在工作区中打开。',
            });
          }
        });
    } else if (fallbackContent) {
      setState({ kind: 'fallback', content: fallbackContent });
    } else if (activeSpaceId) {
      listKbDocuments(activeSpaceId, undefined, controller.signal)
        .then((docs) => {
          if (!controller.signal.aborted) setState({ kind: 'list', docs });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载工作区文档列表' });
          }
        });
    } else {
      setState({ kind: 'list', docs: [] });
    }
    return () => controller.abort();
  }, [activeSpaceId, documentId, fallbackContent]);

  if (state.kind === 'loading') {
    return <div className="side-pane-empty">正在加载文档…</div>;
  }
  if (state.kind === 'error') {
    return (
      <div className="side-pane-content-scroll">
        <div className="side-pane-error-note">{state.message}</div>
      </div>
    );
  }
  if (state.kind === 'list') {
    if (state.docs.length === 0) {
      return (
        <div className="side-pane-empty">
          <span className="side-pane-empty-icon" aria-hidden="true">
            <FileText size={18} strokeWidth={1.75} />
          </span>
          <p className="side-pane-empty-title">当前空间暂无文档</p>
        </div>
      );
    }
    return (
      <div className="side-pane-content-scroll">
        {state.docs.slice(0, 30).map((doc) => (
          <button
            key={doc.id}
            type="button"
            className="side-pane-rec-row"
            onClick={() =>
              openSidePaneTab({
                kind: 'workspace_doc',
                title: doc.title,
                uri: `fdb://${doc.space_id}/kb/${doc.id}`,
                payload: { documentId: doc.id },
              })
            }
          >
            <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="side-pane-rec-body">
              <span className="side-pane-rec-title truncate">{doc.title}</span>
              <span className="side-pane-rec-meta tabular-nums">
                v{doc.version}
              </span>
            </span>
          </button>
        ))}
      </div>
    );
  }

  const title =
    state.kind === 'detail' ? state.doc.title || tab.title : tab.title;
  const content =
    state.kind === 'detail' ? state.doc.content_md : state.content;

  return (
    <div className="side-pane-panel">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">{title}</h3>
          <span className="side-pane-content-sub truncate">{tab.uri}</span>
        </div>
        {documentId && navigation.openDocumentInWorkspace ? (
          <button
            type="button"
            className="side-pane-action-btn"
            onClick={() => navigation.openDocumentInWorkspace?.(documentId)}
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>在工作区中打开</span>
          </button>
        ) : null}
      </div>
      <div className="side-pane-content-scroll selectable">
        {content ? (
          <MarkdownText content={content} />
        ) : (
          <p className="side-pane-empty-desc">该文档暂无正文内容。</p>
        )}
      </div>
    </div>
  );
}

type TableLoadState =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'detail';
      readonly table: TableDetail;
      readonly records: readonly TableRecordView[];
    }
  | { readonly kind: 'list'; readonly tables: readonly TableSummary[] }
  | { readonly kind: 'error'; readonly message: string };

export function SidePaneWorkspaceTableTab({ tab }: { readonly tab: SidePaneTab }) {
  const { activeSpaceId, navigation, openSidePaneTab } = useSidePane();
  const [state, setState] = useState<TableLoadState>({ kind: 'loading' });
  const tableId = tab.payload?.tableId;

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    if (tableId) {
      Promise.all([
        getTable(tableId, controller.signal),
        queryTableRecords(tableId, { limit: 25 }, controller.signal),
      ])
        .then(([table, res]) => {
          if (!controller.signal.aborted) {
            setState({ kind: 'detail', table, records: res.records ?? [] });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法拉取数据表内容' });
          }
        });
    } else if (activeSpaceId) {
      listTables(activeSpaceId, controller.signal)
        .then((tables) => {
          if (!controller.signal.aborted) setState({ kind: 'list', tables });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载多维表格列表' });
          }
        });
    } else {
      setState({ kind: 'list', tables: [] });
    }
    return () => controller.abort();
  }, [activeSpaceId, tableId]);

  if (state.kind === 'loading') {
    return <div className="side-pane-empty">正在加载多维表格…</div>;
  }
  if (state.kind === 'error') {
    return (
      <div className="side-pane-content-scroll">
        <div className="side-pane-error-note">{state.message}</div>
      </div>
    );
  }
  if (state.kind === 'list') {
    if (state.tables.length === 0) {
      return (
        <div className="side-pane-empty">
          <span className="side-pane-empty-icon" aria-hidden="true">
            <Table2 size={18} strokeWidth={1.75} />
          </span>
          <p className="side-pane-empty-title">当前空间暂无多维表格</p>
        </div>
      );
    }
    return (
      <div className="side-pane-content-scroll">
        {state.tables.map((t) => (
          <button
            key={t.id}
            type="button"
            className="side-pane-rec-row"
            onClick={() =>
              openSidePaneTab({
                kind: 'workspace_table',
                title: t.name,
                uri: `fdb://${t.space_id}/tables/${t.id}`,
                payload: { tableId: t.id },
              })
            }
          >
            <Table2 size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="side-pane-rec-body">
              <span className="side-pane-rec-title truncate">{t.name}</span>
              <span className="side-pane-rec-meta truncate">
                {t.description || '多维数据表'}
              </span>
            </span>
          </button>
        ))}
      </div>
    );
  }

  const visibleFields = state.table.fields.slice(0, 6);
  return (
    <div className="side-pane-panel">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">
            {state.table.table.name || tab.title}
          </h3>
          <span className="side-pane-content-sub tabular-nums">
            共 {state.records.length} 条预览记录
          </span>
        </div>
        {tableId && navigation.openTableInWorkspace ? (
          <button
            type="button"
            className="side-pane-action-btn"
            onClick={() =>
              navigation.openTableInWorkspace?.(tableId, tab.payload?.recordId)
            }
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>在工作区中打开</span>
          </button>
        ) : null}
      </div>

      <div className="side-pane-content-scroll selectable">
        {visibleFields.length === 0 ? (
          <p className="side-pane-empty-desc">该数据表暂无字段定义。</p>
        ) : (
          <div className="side-pane-table-wrap">
            <table className="side-pane-table">
              <thead>
                <tr>
                  {visibleFields.map((field) => (
                    <th key={field.id}>{field.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {state.records.length === 0 ? (
                  <tr>
                    <td colSpan={visibleFields.length}>暂无记录</td>
                  </tr>
                ) : (
                  state.records.map((rec) => (
                    <tr key={rec.id}>
                      {visibleFields.map((field) => (
                        <td key={field.id}>
                          {formatCellValue(rec.data?.[field.key])}
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
