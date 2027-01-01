import { useState } from 'react';
import { File, FileText, Folder, RotateCcw, Table2, Trash2 } from 'lucide-react';
import type { WorkspaceNode, WorkspaceNodeId } from '../../api/workspaceTypes';
import { formatDateShort } from '../../hooks/useKb';
import { Sheet } from '../../primitives';
import { nodeKindDisplayLabel } from './workspaceTreeModel';

export interface WorkspaceTrashSheetProps {
  open: boolean; onOpenChange: (open: boolean) => void;
  nodes: readonly WorkspaceNode[]; loading: boolean; error: string | null;
  onRestore: (nodeId: WorkspaceNodeId) => Promise<boolean>;
  onPermanentDelete: (nodeId: WorkspaceNodeId) => Promise<boolean>;
}
type TrashAction = { kind: 'idle' } | { kind: 'confirm'; nodeId: WorkspaceNodeId } | { kind: 'busy'; nodeId: WorkspaceNodeId; op: 'restore' | 'purge' };
const kindIcon = (kind: string) =>
  kind === 'folder' ? <Folder size={14} strokeWidth={1.75} /> : kind === 'table' ? <Table2 size={14} strokeWidth={1.75} /> : kind === 'file' ? <File size={14} strokeWidth={1.75} /> : <FileText size={14} strokeWidth={1.75} />;

export function WorkspaceTrashSheet({ open, onOpenChange, nodes, loading, error, onRestore, onPermanentDelete }: WorkspaceTrashSheetProps) {
  const [action, setAction] = useState<TrashAction>({ kind: 'idle' });
  const run = async (nodeId: WorkspaceNodeId, op: 'restore' | 'purge') => {
    setAction({ kind: 'busy', nodeId, op });
    await (op === 'restore' ? onRestore(nodeId) : onPermanentDelete(nodeId));
    setAction({ kind: 'idle' });
  };
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) setAction({ kind: 'idle' }); onOpenChange(next); }} title="回收站" description="已移除的工作区节点可随时还原，或彻底删除。" className="ws-drawer-sheet">
      <div className="ws-drawer-content" data-testid="workspace-trash-sheet">
        {error ? <div className="kb-roster-error" role="alert"><span>{error}</span></div> : null}
        {loading && nodes.length === 0 ? <div className="ws-drawer-empty" role="status">正在加载回收站…</div>
          : nodes.length === 0 ? <div className="ws-drawer-empty">回收站为空</div> : (
            <ul className="ws-drawer-list">
              {nodes.map((node) => {
                const isBusy = action.kind === 'busy' && action.nodeId === node.id;
                const isConfirm = action.kind === 'confirm' && action.nodeId === node.id;
                return (
                  <li key={node.id} className="ws-drawer-item">
                    <div className="ws-drawer-item-top">
                      <span className="kb-tree-icon" aria-hidden="true">{kindIcon(node.node_kind)}</span>
                      <div className="ws-drawer-item-info">
                        <span className="ws-drawer-item-title">{node.title_cache || '未命名节点'}</span>
                        <span className="ws-drawer-item-meta tabular-nums">{nodeKindDisplayLabel(node.node_kind)}{node.archived_at ? ` · 移入于 ${formatDateShort(node.archived_at)}` : ''}</span>
                      </div>
                    </div>
                    <div className="ws-drawer-item-actions">
                      {isConfirm ? (
                        <>
                          <span className="ws-drawer-confirm-text">彻底删除后不可恢复？</span>
                          <button type="button" className="kb-topbar-btn" onClick={() => setAction({ kind: 'idle' })}>取消</button>
                          <button type="button" className="roster-dialog-btn is-danger" onClick={() => void run(node.id, 'purge')}>确认彻底删除</button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="kb-topbar-btn" disabled={action.kind === 'busy'} onClick={() => void run(node.id, 'restore')}>
                            <RotateCcw size={12} strokeWidth={1.85} /><span>{isBusy && action.op === 'restore' ? '还原中…' : '还原'}</span>
                          </button>
                          <button type="button" className="kb-topbar-btn is-danger-text" disabled={action.kind === 'busy'} onClick={() => setAction({ kind: 'confirm', nodeId: node.id })}>
                            <Trash2 size={12} strokeWidth={1.85} /><span>{isBusy && action.op === 'purge' ? '删除中…' : '彻底删除'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
      </div>
    </Sheet>
  );
}
