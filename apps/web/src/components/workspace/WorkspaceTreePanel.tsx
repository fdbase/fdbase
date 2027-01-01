import type { ReactNode } from 'react';
import {
  ArrowDown, ArrowUp, Brain, ChevronDown, ChevronRight, Copy, File, FilePlus2,
  FileText, Folder, MoreHorizontal, PanelRight, Pencil, Pin, PinOff, Plus, Table2, Trash2, Upload,
} from 'lucide-react';
import type { DocumentId, DocumentSummary, TableId } from '../../api/types';
import type { WorkspaceCreateNodeOption, WorkspaceNode, WorkspaceNodeId } from '../../api/workspaceTypes';
import { Popover } from '../../primitives';
import { useSidePaneOptional } from '../../shell/sidepane';
import { renderWorkspaceOptionIcon } from './workspaceOptionIcon';
import { canCreateChildUnderNode, extractDocIdFromUri, extractTableIdFromUri, isVirtualMemoryNode, MEMORY_PROJECTION_FOLDER_KIND, type UnifiedWorkspaceTree } from './workspaceTreeModel';

export interface WorkspaceTreePanelProps {
  unifiedTree: UnifiedWorkspaceTree; expandedNodes: Readonly<Record<string, boolean>>;
  selectedDocumentId: DocumentId | null; selectedMemoryNodeId: WorkspaceNodeId | null;
  activeDocId: DocumentId | null; activeDocEditTitle: string; openMenuKey: string | null;
  nodeTypes?: readonly WorkspaceCreateNodeOption[]; extensionOptions?: readonly WorkspaceCreateNodeOption[]; tablesEnabled?: boolean;
  onToggleNodeExpanded: (nodeId: WorkspaceNodeId) => void; onSetRowMenuOpen: (key: string, open: boolean) => void;
  onSelectDocument: (docId: DocumentId) => void; onSelectTable?: (tableId: TableId) => void;
  onSelectMemoryNode: (node: WorkspaceNode) => void; onTogglePinNode: (node: WorkspaceNode) => void;
  onCreateSubpage: (parentNodeId: WorkspaceNodeId) => void; onCreateSubtable?: (parentNodeId: WorkspaceNodeId) => void;
  onUploadSubfile: (parentNodeId: WorkspaceNodeId) => void; onCreateSubExtension?: (option: WorkspaceCreateNodeOption, parentNodeId: WorkspaceNodeId) => void;
  onDuplicateNode: (node: WorkspaceNode) => void; onMoveNode: (node: WorkspaceNode, direction: 'up' | 'down') => void;
  onRenameNode: (node: WorkspaceNode) => void; onArchiveNode: (node: WorkspaceNode) => void;
  renderUnindexedDocRow: (doc: DocumentSummary, depth: number) => ReactNode;
}

const renderNodeIcon = (node: WorkspaceNode): ReactNode =>
  node.node_kind === MEMORY_PROJECTION_FOLDER_KIND
    ? (node.title_cache === 'memory' ? <Brain size={14} strokeWidth={1.75} /> : <Folder size={14} strokeWidth={1.75} />)
    : node.node_kind === 'folder' ? <Folder size={14} strokeWidth={1.75} />
      : node.node_kind === 'table' ? <Table2 size={14} strokeWidth={1.75} />
        : node.node_kind === 'file' ? <File size={14} strokeWidth={1.75} />
          : node.node_kind === 'page' ? <FileText size={14} strokeWidth={1.75} />
            : renderWorkspaceOptionIcon(node.icon ?? node.node_kind, 14);

export interface WorkspaceNodeMenuItemsProps {
  node: WorkspaceNode; canHaveChildren: boolean; canDup: boolean; showChildren: boolean;
  canUp: boolean; canDown: boolean; tablesEnabled: boolean; extensionOptions: readonly WorkspaceCreateNodeOption[];
  closeAnd: (fn: () => void) => () => void; onTogglePinNode: (node: WorkspaceNode) => void;
  onCreateSubpage: (parentNodeId: WorkspaceNodeId) => void; onCreateSubtable?: (parentNodeId: WorkspaceNodeId) => void;
  onUploadSubfile: (parentNodeId: WorkspaceNodeId) => void; onCreateSubExtension?: (option: WorkspaceCreateNodeOption, parentNodeId: WorkspaceNodeId) => void;
  onDuplicateNode: (node: WorkspaceNode) => void; onMoveNode: (node: WorkspaceNode, direction: 'up' | 'down') => void;
  onRenameNode: (node: WorkspaceNode) => void; onArchiveNode: (node: WorkspaceNode) => void;
}

export function WorkspaceNodeMenuItems(p: WorkspaceNodeMenuItemsProps) {
  const { node, closeAnd } = p;
  const sidePane = useSidePaneOptional();
  const canOpenSidePane =
    Boolean(sidePane) &&
    (node.node_kind === 'page' ||
      node.node_kind === 'file' ||
      node.node_kind === 'table');
  const handleOpenInSidePane = () => {
    if (!sidePane) return;
    if (node.node_kind === 'table') {
      const tableId = extractTableIdFromUri(node.target_uri);
      if (tableId) {
        sidePane.openSidePaneTab({
          kind: 'workspace_table',
          title: node.title_cache || '多维表格',
          uri: node.target_uri,
          payload: { tableId },
        });
      }
      return;
    }
    const documentId = extractDocIdFromUri(node.target_uri);
    if (documentId) {
      sidePane.openSidePaneTab({
        kind: 'workspace_doc',
        title: node.title_cache || '文档',
        uri: node.target_uri,
        payload: { documentId },
      });
    }
  };
  return (
    <>
      {canOpenSidePane ? (
        <button type="button" className="roster-row-menu-item" onClick={closeAnd(handleOpenInSidePane)}>
          <PanelRight size={13} strokeWidth={1.75} />
          <span>在副屏打开</span>
        </button>
      ) : null}
      <button type="button" className="roster-row-menu-item" onClick={closeAnd(() => p.onTogglePinNode(node))}>{node.is_pinned ? <PinOff size={13} strokeWidth={1.75} /> : <Pin size={13} strokeWidth={1.75} />}<span>{node.is_pinned ? '取消收藏' : '收藏'}</span></button>
      {p.canHaveChildren ? (
        <>
          <button type="button" className="roster-row-menu-item" data-testid={`ws-row-menu-subpage-${node.id}`} onClick={closeAnd(() => p.onCreateSubpage(node.id))}><FilePlus2 size={13} strokeWidth={1.75} /><span>新建子文档</span></button>
          {p.tablesEnabled && p.onCreateSubtable ? <button type="button" className="roster-row-menu-item" data-testid={`ws-row-menu-subtable-${node.id}`} onClick={closeAnd(() => p.onCreateSubtable?.(node.id))}><Table2 size={13} strokeWidth={1.75} /><span>新建子多维表格</span></button> : null}
          <button type="button" className="roster-row-menu-item" data-testid={`ws-row-menu-subfile-${node.id}`} onClick={closeAnd(() => p.onUploadSubfile(node.id))}><Upload size={13} strokeWidth={1.75} /><span>上传子文件</span></button>
          {p.onCreateSubExtension ? p.extensionOptions.map((ext) => (
            <button key={`${ext.provider_plugin}:${ext.node_kind}`} type="button" className="roster-row-menu-item" data-testid={`ws-row-menu-subext-${ext.node_kind}-${node.id}`} onClick={closeAnd(() => p.onCreateSubExtension?.(ext, node.id))}>
              {renderWorkspaceOptionIcon(ext.icon, 13)}<span>新建子{ext.title_zh || ext.title_en}</span>
            </button>
          )) : null}
        </>
      ) : null}
      {p.canDup ? <button type="button" className="roster-row-menu-item" onClick={closeAnd(() => p.onDuplicateNode(node))}><Copy size={13} strokeWidth={1.75} /><span>复制副本</span></button> : null}
      <button type="button" className="roster-row-menu-item" onClick={() => p.onRenameNode(node)}><Pencil size={13} strokeWidth={1.75} /><span>重命名</span></button>
      {p.showChildren ? (
        <>
          <button type="button" className="roster-row-menu-item" disabled={!p.canUp} onClick={closeAnd(() => p.onMoveNode(node, 'up'))}><ArrowUp size={13} strokeWidth={1.75} /><span>上移</span></button>
          <button type="button" className="roster-row-menu-item" disabled={!p.canDown} onClick={closeAnd(() => p.onMoveNode(node, 'down'))}><ArrowDown size={13} strokeWidth={1.75} /><span>下移</span></button>
        </>
      ) : null}
      <button type="button" className="roster-row-menu-item is-danger" onClick={() => p.onArchiveNode(node)}><Trash2 size={13} strokeWidth={1.75} /><span>移至回收站</span></button>
    </>
  );
}

export function WorkspaceTreePanel(props: WorkspaceTreePanelProps) {
  const { unifiedTree, expandedNodes, selectedDocumentId, selectedMemoryNodeId, activeDocId, activeDocEditTitle, openMenuKey, nodeTypes, extensionOptions = [], tablesEnabled = false } = props;

  const activateNode = (node: WorkspaceNode) => {
    if (node.node_kind === MEMORY_PROJECTION_FOLDER_KIND || node.node_kind === 'folder') props.onToggleNodeExpanded(node.id);
    else if (isVirtualMemoryNode(node)) props.onSelectMemoryNode(node);
    else if (node.node_kind === 'table') { const id = extractTableIdFromUri(node.target_uri); if (id && props.onSelectTable) props.onSelectTable(id); }
    else { const id = extractDocIdFromUri(node.target_uri); if (id) props.onSelectDocument(id); }
  };

  const renderNodeRow = (node: WorkspaceNode, depth: number, siblings: readonly WorkspaceNode[], menuPrefix: string, showChildren: boolean): ReactNode => {
    const isMemory = isVirtualMemoryNode(node);
    const canHaveChildren = canCreateChildUnderNode(node, nodeTypes);
    const children = showChildren ? (unifiedTree.childrenByParent.get(node.id) ?? []) : [];
    const hasExpandable = showChildren && (children.length > 0 || node.node_kind === 'folder' || node.node_kind === MEMORY_PROJECTION_FOLDER_KIND);
    const expanded = Boolean(expandedNodes[node.id]);
    const docId = !isMemory ? extractDocIdFromUri(node.target_uri) : null;
    const isSelected = (docId !== null && docId === selectedDocumentId) || (isMemory && node.id === selectedMemoryNodeId);
    const displayTitle = docId !== null && docId === activeDocId ? activeDocEditTitle.trim() || node.title_cache : node.title_cache || '未命名';
    const movable = siblings.filter((s) => !isVirtualMemoryNode(s));
    const idx = movable.findIndex((s) => s.id === node.id);
    const canUp = showChildren && !isMemory && idx > 0;
    const canDown = showChildren && !isMemory && idx >= 0 && idx < movable.length - 1;
    const canDup = !isMemory && (node.node_kind === 'page' || node.node_kind === 'table');
    const menuKey = `${menuPrefix}:${node.id}`;
    const closeAnd = (fn: () => void) => () => { props.onSetRowMenuOpen(menuKey, false); fn(); };

    return (
      <div key={`${menuPrefix}-${node.id}`}>
        <div className={`kb-tree-row-wrap${isSelected ? ' is-selected' : ''}`} style={{ paddingLeft: `${depth * 14}px` }}>
          {hasExpandable ? (
            <button type="button" className="kb-tree-toggle-btn" aria-label={expanded ? `收起 ${displayTitle}` : `展开 ${displayTitle}`} aria-expanded={expanded} onClick={(e) => { e.stopPropagation(); props.onToggleNodeExpanded(node.id); }}>
              {expanded ? <ChevronDown size={13} strokeWidth={1.75} /> : <ChevronRight size={13} strokeWidth={1.75} />}
            </button>
          ) : showChildren ? <span className="kb-tree-toggle-spacer" aria-hidden="true" /> : null}
          <button type="button" className="kb-tree-row" onClick={() => activateNode(node)} aria-current={isSelected ? 'true' : undefined} title={displayTitle}>
            <span className="kb-tree-icon" aria-hidden="true">{renderNodeIcon(node)}</span>
            <span className="kb-tree-body"><span className="kb-tree-title">{displayTitle}</span></span>
            {isMemory ? <span className="ws-readonly-pill">只读</span> : null}
          </button>
          {!isMemory ? (
            <div className="kb-tree-row-actions">
              {canHaveChildren ? (
                <button type="button" className="kb-tree-quick-add-btn" aria-label={`在 ${displayTitle} 下新建子文档`} title="新建子文档" data-testid={`ws-tree-quick-add-${node.id}`} onClick={(e) => { e.stopPropagation(); props.onCreateSubpage(node.id); }}>
                  <Plus size={13} strokeWidth={1.85} />
                </button>
              ) : null}
              <Popover.Root open={openMenuKey === menuKey} onOpenChange={(open) => props.onSetRowMenuOpen(menuKey, open)}>
                <Popover.Trigger className="kb-tree-more-btn" aria-label={`${displayTitle} 更多操作`} title="更多操作" onClick={(e) => e.stopPropagation()}>
                  <MoreHorizontal size={14} strokeWidth={1.75} />
                </Popover.Trigger>
                <Popover.Portal><Popover.Positioner side="bottom" align="end" sideOffset={4}><Popover.Popup className="roster-row-menu">
                  <WorkspaceNodeMenuItems node={node} canHaveChildren={canHaveChildren} canDup={canDup} showChildren={showChildren} canUp={canUp} canDown={canDown} tablesEnabled={tablesEnabled} extensionOptions={extensionOptions} closeAnd={closeAnd} onTogglePinNode={props.onTogglePinNode} onCreateSubpage={props.onCreateSubpage} onCreateSubtable={props.onCreateSubtable} onUploadSubfile={props.onUploadSubfile} onCreateSubExtension={props.onCreateSubExtension} onDuplicateNode={props.onDuplicateNode} onMoveNode={props.onMoveNode} onRenameNode={props.onRenameNode} onArchiveNode={props.onArchiveNode} />
                </Popover.Popup></Popover.Positioner></Popover.Portal>
              </Popover.Root>
            </div>
          ) : null}
        </div>
        {hasExpandable && expanded ? <div>{children.map((c) => renderNodeRow(c, depth + 1, children, menuPrefix, true))}</div> : null}
      </div>
    );
  };

  const rootNodes = unifiedTree.childrenByParent.get('root') ?? [];
  return (
    <div className="ws-tree-root" data-testid="workspace-unified-tree">
      {unifiedTree.pinnedNodes.length > 0 ? (
        <section className="ws-tree-section" aria-label="收藏">
          <div className="kb-roster-section-label"><span>收藏</span><span className="tabular-nums">{unifiedTree.pinnedNodes.length}</span></div>
          {unifiedTree.pinnedNodes.map((n) => renderNodeRow(n, 0, unifiedTree.pinnedNodes, 'pin', false))}
        </section>
      ) : null}
      <section className="ws-tree-section" aria-label="工作区目录">
        {unifiedTree.pinnedNodes.length > 0 ? <div className="kb-roster-section-label"><span>全部页面</span></div> : null}
        {rootNodes.map((n) => renderNodeRow(n, 0, rootNodes, 'node', true))}
      </section>
      {unifiedTree.unindexedDocuments.length > 0 ? (
        <section className="ws-tree-section" aria-label="其他文档">
          <div className="kb-roster-section-label"><span>其他文档</span><span className="tabular-nums">{unifiedTree.unindexedDocuments.length}</span></div>
          {unifiedTree.unindexedDocuments.map((doc) => props.renderUnindexedDocRow(doc, 0))}
        </section>
      ) : null}
    </div>
  );
}
