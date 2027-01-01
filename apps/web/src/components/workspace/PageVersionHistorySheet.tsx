import { useEffect, useState } from 'react';
import { History, RotateCcw } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { getPageVersion, listPageVersions, restorePageVersion } from '../../api/workspace';
import type { DocumentDetail, DocumentId, SpaceId } from '../../api/types';
import type { PageVersionDetail, PageVersionSummary } from '../../api/workspaceTypes';
import { formatDateShort } from '../../hooks/useKb';
import { Sheet } from '../../primitives';
import { MarkdownText } from '../../views/chat/MarkdownText';

export interface PageVersionHistorySheetProps {
  open: boolean; onOpenChange: (open: boolean) => void; spaceId: SpaceId;
  pageId: DocumentId | null; pageTitle: string; onRestored: (doc: DocumentDetail) => void;
}
interface VersionState {
  versions: PageVersionSummary[]; selectedId: string | null; detail: PageVersionDetail | null;
  phase: 'idle' | 'loading_list' | 'loading_detail' | 'restoring'; confirmId: string | null; error: string | null;
}
const INITIAL: VersionState = { versions: [], selectedId: null, detail: null, phase: 'idle', confirmId: null, error: null };

export function PageVersionHistorySheet({ open, onOpenChange, spaceId, pageId, pageTitle, onRestored }: PageVersionHistorySheetProps) {
  const [state, setState] = useState<VersionState>(INITIAL);

  useEffect(() => {
    if (!open || !spaceId || !pageId) { setState(INITIAL); return; }
    const ctrl = new AbortController();
    setState((p) => ({ ...p, phase: 'loading_list', error: null, confirmId: null }));
    listPageVersions(spaceId, pageId, 50, ctrl.signal)
      .then((res) => { if (!ctrl.signal.aborted) setState({ versions: res.versions, selectedId: res.versions[0]?.id ?? null, detail: null, phase: 'idle', confirmId: null, error: null }); })
      .catch((err) => { if (!ctrl.signal.aborted) setState((p) => ({ ...p, phase: 'idle', error: humanizeApiError(err) })); });
    return () => ctrl.abort();
  }, [open, pageId, spaceId]);

  useEffect(() => {
    if (!open || !spaceId || !pageId || !state.selectedId) return;
    const vid = state.selectedId;
    const ctrl = new AbortController();
    setState((p) => ({ ...p, phase: 'loading_detail', error: null }));
    getPageVersion(spaceId, pageId, vid, ctrl.signal)
      .then((detail) => { if (!ctrl.signal.aborted) setState((p) => (p.selectedId === vid ? { ...p, detail, phase: 'idle' } : p)); })
      .catch((err) => { if (!ctrl.signal.aborted) setState((p) => ({ ...p, phase: 'idle', error: humanizeApiError(err) })); });
    return () => ctrl.abort();
  }, [open, pageId, spaceId, state.selectedId]);

  const handleRestore = async (vid: string) => {
    if (!spaceId || !pageId || state.phase === 'restoring') return;
    setState((p) => ({ ...p, phase: 'restoring', error: null }));
    try { onRestored(await restorePageVersion(spaceId, pageId, vid)); onOpenChange(false); }
    catch (err) { setState((p) => ({ ...p, phase: 'idle', error: humanizeApiError(err) })); }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange} title="版本历史" description={pageTitle ? `${pageTitle} · 恢复前会自动保存当前快照` : undefined} className="ws-version-sheet">
      <div className="ws-drawer-content" data-testid="page-version-history-sheet">
        {state.error ? <div className="kb-roster-error" role="alert"><span>{state.error}</span></div> : null}
        {state.phase === 'loading_list' && state.versions.length === 0 ? <div className="ws-drawer-empty" role="status">正在加载历史版本…</div>
          : state.versions.length === 0 ? <div className="ws-drawer-empty">暂无历史快照。编辑并保存文档后会自动记录版本。</div> : (
            <div className="ws-version-layout">
              <ul className="ws-version-list" aria-label="版本快照列表">
                {state.versions.map((ver) => (
                  <li key={ver.id}>
                    <button type="button" className={`ws-version-row${ver.id === state.selectedId ? ' is-selected' : ''}`} onClick={() => setState((p) => ({ ...p, selectedId: ver.id, confirmId: null }))} aria-current={ver.id === state.selectedId ? 'true' : undefined}>
                      <div className="ws-version-row-top">
                        <span className="kb-version-pill tabular-nums">v{ver.version_num}</span>
                        <span className="ws-drawer-item-meta tabular-nums">{formatDateShort(ver.created_at)}</span>
                      </div>
                      <span className="ws-drawer-item-title">{ver.title}</span>
                      <span className="ws-drawer-item-meta tabular-nums">{ver.char_count} 字符</span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="ws-version-preview">
                {state.phase === 'loading_detail' ? <div className="ws-drawer-empty" role="status">正在加载快照内容…</div>
                  : state.detail ? (
                    <>
                      <div className="ws-version-preview-header">
                        <div className="ws-version-preview-heading">
                          <span className="ws-version-preview-title"><History size={13} strokeWidth={1.8} aria-hidden="true" /><span>{state.detail.title}</span></span>
                          <span className="ws-drawer-item-meta tabular-nums">v{state.detail.version_num} · {formatDateShort(state.detail.created_at)}</span>
                        </div>
                        {state.confirmId === state.detail.id ? (
                          <div className="ws-drawer-item-actions">
                            <button type="button" className="kb-topbar-btn" disabled={state.phase === 'restoring'} onClick={() => setState((p) => ({ ...p, confirmId: null }))}>取消</button>
                            <button type="button" className="kb-topbar-btn is-primary" disabled={state.phase === 'restoring'} onClick={() => void handleRestore(state.detail!.id)}>{state.phase === 'restoring' ? '恢复中…' : '确认恢复'}</button>
                          </div>
                        ) : (
                          <button type="button" className="kb-topbar-btn is-primary" disabled={state.phase === 'restoring'} onClick={() => setState((p) => ({ ...p, confirmId: state.detail?.id ?? null }))}>
                            <RotateCcw size={12} strokeWidth={1.85} /><span>恢复此版本</span>
                          </button>
                        )}
                      </div>
                      <div className="ws-version-preview-body">{state.detail.content_md.trim() ? <MarkdownText content={state.detail.content_md} /> : <p className="kb-preview-empty">此快照正文为空</p>}</div>
                    </>
                  ) : <div className="ws-drawer-empty">选择左侧版本以预览内容</div>}
              </div>
            </div>
          )}
      </div>
    </Sheet>
  );
}
