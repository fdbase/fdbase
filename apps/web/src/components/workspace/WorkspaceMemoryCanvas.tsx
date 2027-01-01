import { Brain } from 'lucide-react';
import type { DocumentDetail, DocumentId, SpaceId } from '../../api/types';
import type { WorkspaceNode, WorkspaceNodeId } from '../../api/workspaceTypes';
import { MarkdownText } from '../../views/chat/MarkdownText';
import { PageVersionHistorySheet } from './PageVersionHistorySheet';
import { WorkspaceTrashSheet } from './WorkspaceTrashSheet';
import type { MemoryProjectionPreview } from './workspaceTreeModel';

export function WorkspaceMemoryCanvas({
  node, preview, loading, error,
}: { node: WorkspaceNode; preview: MemoryProjectionPreview; loading: boolean; error: string | null }) {
  return (
    <div className="kb-canvas" data-testid="workspace-memory-preview">
      <div className="kb-doc-topbar">
        <div className="kb-doc-topbar-left">
          <div className="kb-doc-breadcrumb"><span>{node.target_uri}</span></div>
          <div className="kb-doc-title-row">
            <span className="kb-tree-icon" aria-hidden="true"><Brain size={16} strokeWidth={1.75} /></span>
            <span className="ws-memory-preview-title">{preview.title}</span>
            <span className="ws-readonly-pill">只读记忆投影</span>
          </div>
        </div>
        <div className="kb-doc-topbar-right"><span className="ws-save-status">{preview.subtitle}</span></div>
      </div>
      {error ? <div className="kb-doc-banner-error" role="alert">{error}</div> : null}
      <div className="kb-doc-body"><div className="kb-doc-inner">
        {loading ? <div className="kb-status-hint" role="status">正在加载记忆投影…</div> : <div className="kb-preview-surface"><MarkdownText content={preview.markdown} /></div>}
      </div></div>
    </div>
  );
}

export function WorkspaceDrawers(props: {
  trashOpen: boolean; versionsOpen: boolean; onClose: () => void;
  trashedNodes: readonly WorkspaceNode[]; loadingTrash: boolean; trashError: string | null;
  onRestoreTrash: (nodeId: WorkspaceNodeId) => Promise<boolean>;
  onPermanentDeleteTrash: (nodeId: WorkspaceNodeId) => Promise<boolean>;
  spaceId: SpaceId; pageId: DocumentId | null; pageTitle: string;
  onRestoredVersion: (doc: DocumentDetail) => void;
}) {
  return (
    <>
      <WorkspaceTrashSheet open={props.trashOpen} onOpenChange={(o) => { if (!o) props.onClose(); }} nodes={props.trashedNodes} loading={props.loadingTrash} error={props.trashError} onRestore={props.onRestoreTrash} onPermanentDelete={props.onPermanentDeleteTrash} />
      <PageVersionHistorySheet open={props.versionsOpen} onOpenChange={(o) => { if (!o) props.onClose(); }} spaceId={props.spaceId} pageId={props.pageId} pageTitle={props.pageTitle} onRestored={props.onRestoredVersion} />
    </>
  );
}
