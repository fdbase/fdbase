import { useCallback, useState, type ReactNode } from 'react';
import {
  BookOpen, Check, ChevronDown, ChevronRight, Copy, Download, File, FilePlus2, FileText,
  Folder, History, MoreHorizontal, Pencil, Plus, Save, Search, Table2, Trash2, Upload, X,
} from 'lucide-react';
import { humanizeApiError } from '../api/client';
import { createTable } from '../api/endpoints';
import type { DocumentId, DocumentSummary, FolderId, TableId } from '../api/types';
import { WorkspaceTablesTreeSection } from '../components/kb/WorkspaceTablesTreeSection';
import { BlockWorkspaceEditor } from '../components/workspace/BlockWorkspaceEditor';
import { WorkspaceDrawers, WorkspaceMemoryCanvas } from '../components/workspace/WorkspaceMemoryCanvas';
import { WorkspaceTreePanel } from '../components/workspace/WorkspaceTreePanel';
import { isVirtualMemoryNode } from '../components/workspace/workspaceTreeModel';
import { formatDateShort, formatFileSize, useKb } from '../hooks/useKb';
import { guardFormImeEnter } from '../lib/ime';
import { Dialog, Popover, Select } from '../primitives';
import { useAppWorkspace } from '../state/app-store';
import './kb-view.css';
const SAVE_STATUS_LABEL = { saved: '已保存', saving: '保存中…', unsaved: '未保存' } as const;

/* ==========================================================================
   KbView Component
   ========================================================================== */

export interface KbViewProps {
  selectedDocumentId: DocumentId | null;
  onSelectDocument: (id: DocumentId | null) => void;
  onSelectTable?: (tableId: TableId) => void;
  rosterCollapsed?: boolean;
}

export function KbView({
  selectedDocumentId,
  onSelectDocument,
  onSelectTable,
  rosterCollapsed = false,
}: KbViewProps) {
  const { isPluginEnabled } = useAppWorkspace();
  const kb = useKb({ selectedDocumentId, onSelectDocument });
  const [quickTable, setQuickTable] = useState<{ phase: 'idle' | 'creating'; error: string | null }>({ phase: 'idle', error: null });
  const creatingTable = quickTable.phase === 'creating';

  const handleCreateQuickTable = useCallback(async () => {
    if (!kb.effectiveSpaceId || !onSelectTable || creatingTable) return;
    setQuickTable({ phase: 'creating', error: null });
    kb.setAddMenuOpen(false);
    try {
      const created = await createTable({ space_id: kb.effectiveSpaceId, name: '未命名数据表' });
      setQuickTable({ phase: 'idle', error: null });
      onSelectTable(created.table.id);
    } catch (err) {
      setQuickTable({ phase: 'idle', error: humanizeApiError(err) });
    }
  }, [creatingTable, kb, onSelectTable]);

  const renderDocRow = (doc: DocumentSummary, depth: number): ReactNode => {
    const isSelected = doc.id === selectedDocumentId;
    const liveTitle =
      isSelected && kb.docDetail?.id === doc.id
        ? kb.editTitle.trim() || doc.title
        : doc.title;
    const menuKey = `doc:${doc.id}`;
    return (
      <div
        key={doc.id}
        className={`kb-tree-row-wrap${isSelected ? ' is-selected' : ''}`}
        style={{ paddingLeft: `${depth * 14}px` }}
      >
        <button
          type="button"
          className="kb-tree-row"
          onClick={() => void kb.requestSelectDocument(doc.id)}
          aria-current={isSelected ? 'true' : undefined}
        >
          <span className="kb-tree-icon" aria-hidden="true">
            {doc.kind === 'markdown' ? (
              <FileText size={14} strokeWidth={1.75} />
            ) : (
              <File size={14} strokeWidth={1.75} />
            )}
          </span>
          <span className="kb-tree-body">
            <span className="kb-tree-title">{liveTitle}</span>
            <span className="kb-tree-meta tabular-nums">
              v{doc.version} · {formatFileSize(doc.size_bytes)}
            </span>
          </span>
        </button>

        <Popover.Root
          open={kb.openMenuKey === menuKey}
          onOpenChange={(open) => kb.setRowMenuOpen(menuKey, open)}
        >
          <Popover.Trigger
            className="kb-tree-more-btn"
            aria-label={`${doc.title} 更多操作`}
            onClick={(e) => e.stopPropagation()}
          >
            <MoreHorizontal size={14} strokeWidth={1.75} />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="bottom" align="end" sideOffset={4}>
              <Popover.Popup className="roster-row-menu">
                <button
                  type="button"
                  className="roster-row-menu-item"
                  onClick={() => kb.openRenameModal({ kind: 'document', doc })}
                >
                  <Pencil size={13} strokeWidth={1.75} />
                  <span>重命名</span>
                </button>
                <button
                  type="button"
                  className="roster-row-menu-item"
                  onClick={() => {
                    kb.setRowMenuOpen(menuKey, false);
                    void kb.handleDownload(doc);
                  }}
                >
                  <Download size={13} strokeWidth={1.75} />
                  <span>下载</span>
                </button>
                <button
                  type="button"
                  className="roster-row-menu-item is-danger"
                  onClick={() => kb.openDeleteModal({ kind: 'document', doc })}
                >
                  <Trash2 size={13} strokeWidth={1.75} />
                  <span>删除</span>
                </button>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    );
  };

  const renderFolderTree = (
    parentId: FolderId | 'root',
    depth: number,
  ): ReactNode => {
    const childFolders = kb.childFoldersByParent.get(parentId) ?? [];
    const childDocs = kb.docsByFolder.get(parentId) ?? [];

    return (
      <>
        {childFolders.map((folder) => {
          const expanded = Boolean(kb.expandedFolders[folder.id]);
          const subFolderCount = (
            kb.childFoldersByParent.get(folder.id) ?? []
          ).length;
          const subDocCount = (kb.docsByFolder.get(folder.id) ?? []).length;
          const totalChildren = subFolderCount + subDocCount;
          const menuKey = `folder:${folder.id}`;

          return (
            <div key={folder.id}>
              <div
                className="kb-tree-row-wrap"
                style={{ paddingLeft: `${depth * 14}px` }}
              >
                <button
                  type="button"
                  className="kb-tree-row"
                  onClick={() => kb.toggleFolderExpanded(folder.id)}
                  aria-expanded={expanded}
                >
                  <span className="kb-tree-chevron" aria-hidden="true">
                    {expanded ? (
                      <ChevronDown size={13} strokeWidth={1.75} />
                    ) : (
                      <ChevronRight size={13} strokeWidth={1.75} />
                    )}
                  </span>
                  <span className="kb-tree-icon" aria-hidden="true">
                    <Folder size={14} strokeWidth={1.75} />
                  </span>
                  <span className="kb-tree-body">
                    <span className="kb-tree-title">{folder.name}</span>
                  </span>
                  {totalChildren > 0 ? (
                    <span className="kb-tree-count tabular-nums">
                      {totalChildren}
                    </span>
                  ) : null}
                </button>

                <Popover.Root
                  open={kb.openMenuKey === menuKey}
                  onOpenChange={(open) => kb.setRowMenuOpen(menuKey, open)}
                >
                  <Popover.Trigger
                    className="kb-tree-more-btn"
                    aria-label={`${folder.name} 更多操作`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <MoreHorizontal size={14} strokeWidth={1.75} />
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner side="bottom" align="end" sideOffset={4}>
                      <Popover.Popup className="roster-row-menu">
                        <button
                          type="button"
                          className="roster-row-menu-item"
                          onClick={() => kb.openNewDocModal(folder.id)}
                        >
                          <FilePlus2 size={13} strokeWidth={1.75} />
                          <span>新建文档</span>
                        </button>
                        <button
                          type="button"
                          className="roster-row-menu-item"
                          onClick={() => kb.handleTriggerUpload(folder.id)}
                        >
                          <Upload size={13} strokeWidth={1.75} />
                          <span>上传文件</span>
                        </button>
                        <button
                          type="button"
                          className="roster-row-menu-item"
                          onClick={() =>
                            kb.openRenameModal({ kind: 'folder', folder })
                          }
                        >
                          <Pencil size={13} strokeWidth={1.75} />
                          <span>重命名</span>
                        </button>
                        <button
                          type="button"
                          className="roster-row-menu-item is-danger"
                          onClick={() =>
                            kb.openDeleteModal({ kind: 'folder', folder })
                          }
                        >
                          <Trash2 size={13} strokeWidth={1.75} />
                          <span>删除文件夹</span>
                        </button>
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>
              </div>

              {expanded ? renderFolderTree(folder.id, depth + 1) : null}
            </div>
          );
        })}

        {childDocs.map((doc) => renderDocRow(doc, depth))}
      </>
    );
  };

  const { modal } = kb;
  const hasWorkspaceTableNodes = kb.workspaceNodes.some((n) => !n.archived_at && n.node_kind === 'table');
  const selectableParentNodes = kb.workspaceNodes.filter((n) => !n.archived_at && !isVirtualMemoryNode(n));

  return (
    <div className="kb-shell">
      <input
        ref={kb.fileInputRef}
        type="file"
        className="kb-hidden-file-input"
        onChange={(e) => void kb.handleFileInputChange(e)}
      />

      {!rosterCollapsed ? (
        <aside className="kb-roster" aria-label="知识工作区目录">
          <div className="kb-roster-header">
            <h1 className="kb-roster-title">知识工作区</h1>
            <div className="kb-roster-actions">
              <button type="button" className={`roster-circle-btn${kb.searchOpen ? ' is-active' : ''}`} onClick={kb.toggleSearch} aria-label="搜索知识工作区" aria-pressed={kb.searchOpen} title="搜索知识工作区">
                <Search size={15} strokeWidth={1.75} />
              </button>
              <button type="button" className={`roster-circle-btn${kb.trashOpen ? ' is-active' : ''}`} onClick={kb.openTrashDrawer} disabled={!kb.effectiveSpaceId} aria-label="打开回收站" aria-pressed={kb.trashOpen} title="回收站">
                <Trash2 size={15} strokeWidth={1.75} />
              </button>

              <Popover.Root
                open={kb.addMenuOpen}
                onOpenChange={kb.setAddMenuOpen}
              >
                <Popover.Trigger
                  className="roster-circle-btn"
                  aria-label="新建知识节点"
                  title="新建文档、多维表格或上传文件"
                  disabled={!kb.effectiveSpaceId || kb.uploading || creatingTable}
                >
                  <Plus size={15} strokeWidth={1.75} />
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="bottom" align="end" sideOffset={8}>
                    <Popover.Popup className="roster-row-menu">
                      <button
                        type="button"
                        className="ws-create-menu-item"
                        onClick={() => kb.openNewDocModal('')}
                      >
                        <FileText size={14} strokeWidth={1.75} />
                        <span className="ws-create-menu-text">
                          <span className="ws-create-menu-label">新建文档</span>
                        </span>
                      </button>
                      {onSelectTable && isPluginEnabled('core.tables') ? (
                        <button
                          type="button"
                          className="ws-create-menu-item"
                          disabled={creatingTable}
                          onClick={() => void handleCreateQuickTable()}
                        >
                          <Table2 size={14} strokeWidth={1.75} />
                          <span className="ws-create-menu-text">
                            <span className="ws-create-menu-label">
                              {creatingTable ? '创建数据表中…' : '新建多维表格'}
                            </span>
                          </span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ws-create-menu-item"
                        onClick={() => kb.handleTriggerUpload(undefined)}
                      >
                        <Upload size={14} strokeWidth={1.75} />
                        <span className="ws-create-menu-text">
                          <span className="ws-create-menu-label">上传文件</span>
                        </span>
                      </button>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            </div>
          </div>

          {kb.spaces.length > 0 ? (
            <div className="kb-space-bar">
              <Select
                className="kb-space-select"
                ariaLabel="选择所属空间"
                value={kb.effectiveSpaceId}
                onChange={(spaceId) => void kb.handleSelectSpace(spaceId)}
                options={kb.spaces.map((space) => ({
                  value: space.id,
                  label: space.name,
                }))}
              />
            </div>
          ) : null}

          {kb.searchOpen ? (
            <div className="kb-search-wrap">
              <input
                ref={kb.searchInputRef}
                type="text"
                className="kb-search-input"
                value={kb.searchInput}
                placeholder="全文检索中英文文档…"
                onChange={(e) => kb.handleSearchInputChange(e.target.value)}
                onCompositionStart={kb.handleSearchCompositionStart}
                onCompositionEnd={(e) =>
                  kb.handleSearchCompositionEnd(e.currentTarget.value)
                }
              />
              {kb.searchInput ? (
                <button
                  type="button"
                  className="kb-search-clear"
                  aria-label="清除搜索"
                  onClick={kb.clearSearch}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="kb-roster-scroll">
            {kb.treeError || quickTable.error ? (
              <div className="kb-roster-error" role="alert">
                <span>{kb.treeError || quickTable.error}</span>
              </div>
            ) : null}

            {kb.uploading ? (
              <div className="kb-roster-section-label">正在上传文件…</div>
            ) : null}

            {kb.searchOpen && kb.effectiveSearch.trim().length > 0 ? (
              kb.searching ? (
                <div className="kb-roster-empty">正在检索…</div>
              ) : kb.searchHits.length === 0 ? (
                <div className="kb-roster-empty">未找到匹配的文档</div>
              ) : (
                <>
                  <div className="kb-roster-section-label">
                    <span>搜索结果</span>
                    <span className="tabular-nums">{kb.searchHits.length}</span>
                  </div>
                  {kb.searchHits.map((hit) => {
                    const isSelected = hit.document.id === selectedDocumentId;
                    return (
                      <button
                        key={hit.document.id}
                        type="button"
                        className={`kb-search-hit${isSelected ? ' is-selected' : ''}`}
                        onClick={() => void kb.requestSelectDocument(hit.document.id)}
                      >
                        <span className="kb-search-hit-top">
                          <span className="kb-tree-icon" aria-hidden="true">
                            {hit.document.kind === 'markdown' ? (
                              <FileText size={13} strokeWidth={1.75} />
                            ) : (
                              <File size={13} strokeWidth={1.75} />
                            )}
                          </span>
                          <span className="kb-search-hit-title">
                            {hit.document.title}
                          </span>
                        </span>
                        {hit.snippet ? (
                          <span className="kb-search-hit-snippet">
                            {hit.snippet}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </>
              )
            ) : (
              <>
                {kb.unifiedTree.useWorkspaceTree ? (
                  <WorkspaceTreePanel
                    unifiedTree={kb.unifiedTree} expandedNodes={kb.expandedNodes}
                    selectedDocumentId={selectedDocumentId} selectedMemoryNodeId={kb.selectedMemoryNode?.id ?? null}
                    activeDocId={kb.docDetail?.id ?? null} activeDocEditTitle={kb.editTitle} openMenuKey={kb.openMenuKey}
                    onToggleNodeExpanded={kb.toggleNodeExpanded} onSetRowMenuOpen={kb.setRowMenuOpen}
                    onSelectDocument={(id) => void kb.requestSelectDocument(id)} onSelectTable={onSelectTable}
                    onSelectMemoryNode={(node) => void kb.handleSelectMemoryNode(node)}
                    onTogglePinNode={(node) => void kb.handleTogglePinNode(node)}
                    onCreateSubpage={(parentId) => kb.openNewDocModal('', parentId)}
                    onUploadSubfile={(parentId) => kb.handleTriggerUpload(undefined, parentId)}
                    onDuplicateNode={(node) => void kb.handleDuplicateNode(node)}
                    onMoveNode={(node, dir) => void kb.handleMoveNode(node, dir)}
                    onRenameNode={(node) => kb.openRenameModal({ kind: 'workspace_node', node })}
                    onArchiveNode={(node) => kb.openDeleteModal({ kind: 'workspace_node', node })}
                    renderUnindexedDocRow={renderDocRow}
                  />
                ) : kb.loadingTree && kb.folders.length === 0 && kb.documents.length === 0 ? (
                  <div className="kb-roster-empty">正在加载知识工作区…</div>
                ) : kb.folders.length === 0 && kb.documents.length === 0 ? (
                  <div className="kb-roster-empty">暂无文档</div>
                ) : (
                  renderFolderTree('root', 0)
                )}
                {onSelectTable && isPluginEnabled('core.tables') && !hasWorkspaceTableNodes ? (
                  <WorkspaceTablesTreeSection spaceId={kb.effectiveSpaceId} onSelectTable={onSelectTable} />
                ) : null}
              </>
            )}
          </div>
        </aside>
      ) : null}

      {/* Right KB Canvas */}
      {kb.selectedMemoryNode && kb.memoryPreview ? (
        <WorkspaceMemoryCanvas node={kb.selectedMemoryNode} preview={kb.memoryPreview} loading={kb.loadingMemoryPreview} error={kb.memoryPreviewError} />
      ) : !selectedDocumentId ? (
        <div className="kb-canvas kb-canvas-empty">
          <div className="kb-empty-state">
            <div className="kb-empty-icon" aria-hidden="true">
              <BookOpen size={22} strokeWidth={1.6} />
            </div>
            <h2 className="kb-empty-title">知识工作区</h2>
            <p className="kb-empty-desc">
              选择文档开始编辑，或在对话中输入 @ 引用。
            </p>
            <div className="kb-empty-actions">
              <button
                type="button"
                className="kb-btn-primary"
                disabled={!kb.effectiveSpaceId}
                onClick={() => kb.openNewDocModal('')}
              >
                <FilePlus2 size={15} strokeWidth={1.9} />
                <span>新建文档</span>
              </button>
              <button
                type="button"
                className="kb-btn-secondary"
                disabled={!kb.effectiveSpaceId || kb.uploading}
                onClick={() => kb.handleTriggerUpload(undefined)}
              >
                <Upload size={15} strokeWidth={1.85} />
                <span>{kb.uploading ? '上传中…' : '上传文件'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : kb.loadingDoc && !kb.docDetail ? (
        <div className="kb-canvas">
          <div className="kb-status-hint" role="status">
            正在加载文档内容…
          </div>
        </div>
      ) : kb.docError ? (
        <div className="kb-canvas">
          <div className="kb-doc-banner-error" role="alert">
            {kb.docError}
          </div>
        </div>
      ) : kb.docDetail ? (
        <div className="kb-canvas">
          <div className="kb-doc-topbar">
            <div className="kb-doc-topbar-left">
              <div className="kb-doc-breadcrumb">
                {kb.docBreadcrumb.map((crumb, idx) => {
                  const isLast = idx === kb.docBreadcrumb.length - 1;
                  const label = isLast ? kb.editTitle.trim() || crumb : crumb;
                  return (
                    <span key={`${crumb}-${idx}`}>
                      {idx > 0 ? ' / ' : ''}
                      {label}
                    </span>
                  );
                })}
              </div>
              <div className="kb-doc-title-row">
                <input
                  type="text"
                  className="kb-doc-title-input"
                  value={kb.editTitle}
                  aria-label="文档标题"
                  onChange={(e) => kb.setEditTitle(e.target.value)}
                  onCompositionStart={kb.handleTitleCompositionStart}
                  onCompositionEnd={kb.handleTitleCompositionEnd}
                  onKeyDown={kb.handleTitleKeyDown}
                />
                <span className="kb-version-pill tabular-nums">v{kb.docDetail.version}</span>
                <span className={`ws-save-status${kb.saveStatus === 'unsaved' ? ' is-unsaved' : ''}`} role="status" aria-live="polite" data-testid="kb-save-status">
                  {SAVE_STATUS_LABEL[kb.saveStatus]}
                </span>
              </div>
            </div>

            <div className="kb-doc-topbar-right">
              {kb.docDetail.kind === 'markdown' ? (
                <div
                  className="kb-segmented"
                  role="tablist"
                  aria-label="视图模式"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={kb.editorMode === 'edit'}
                    className={`kb-segmented-btn${kb.editorMode === 'edit' ? ' is-active' : ''}`}
                    onClick={() => kb.setEditorMode('edit')}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={kb.editorMode === 'preview'}
                    className={`kb-segmented-btn${kb.editorMode === 'preview' ? ' is-active' : ''}`}
                    onClick={() => kb.setEditorMode('preview')}
                  >
                    预览
                  </button>
                </div>
              ) : null}

              {kb.docDetail.kind === 'markdown' ? (
                <button type="button" className="kb-topbar-btn" aria-label="版本历史" title="查看与恢复历史版本" onClick={() => void kb.openVersionsDrawer()}>
                  <History size={13} strokeWidth={1.85} /><span>历史</span>
                </button>
              ) : null}
              <button type="button" className="kb-topbar-btn" disabled={kb.downloading} onClick={() => { if (kb.docDetail) void kb.handleDownload(kb.docDetail); }}>
                <Download size={13} strokeWidth={1.85} />
                <span>{kb.downloading ? '下载中…' : '下载'}</span>
              </button>

              {kb.docDetail.kind === 'markdown' || kb.isDirty ? (
                <button
                  type="button"
                  className="kb-topbar-btn is-primary"
                  disabled={kb.saving || !kb.isDirty}
                  onClick={() => void kb.handleSaveDocument()}
                  title="保存 (⌘S)"
                >
                  <Save size={13} strokeWidth={1.85} />
                  <span>{kb.saving ? '保存中…' : '保存'}</span>
                </button>
              ) : null}
            </div>
          </div>

          {kb.saveError ? (
            <div className="kb-doc-banner-error" role="alert">
              {kb.saveError}
            </div>
          ) : null}

          <div className="kb-doc-body">
            <div className="kb-doc-inner">
              {kb.docDetail.kind === 'markdown' ? (
                <BlockWorkspaceEditor
                  spaceId={kb.docDetail.space_id} value={kb.editContent} mode={kb.editorMode} onChange={kb.setEditContent}
                  onCompositionStart={kb.handleEditorCompositionStart} onCompositionEnd={kb.handleEditorCompositionEnd}
                  onKeyDown={kb.handleEditorKeyDown} onOpenTable={onSelectTable}
                  onOpenDocument={(id) => void kb.requestSelectDocument(id)} wikiPages={kb.wikiPages}
                />
              ) : (
                <>
                  <div className="kb-file-card">
                    <div className="kb-file-card-left">
                      <span className="kb-file-icon-box" aria-hidden="true">
                        <File size={20} strokeWidth={1.7} />
                      </span>
                      <div className="kb-file-meta-col">
                        <span className="kb-file-name">
                          {kb.docDetail.title}
                        </span>
                        <div className="kb-file-specs tabular-nums">
                          <span>{kb.docDetail.mime_type}</span>
                          <span>·</span>
                          <span>{formatFileSize(kb.docDetail.size_bytes)}</span>
                          <span>·</span>
                          <span>v{kb.docDetail.version}</span>
                          <span>·</span>
                          <span>
                            更新于 {formatDateShort(kb.docDetail.updated_at)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      className="kb-btn-primary"
                      disabled={kb.downloading}
                      onClick={() => {
                        if (kb.docDetail) void kb.handleDownload(kb.docDetail);
                      }}
                    >
                      <Download size={14} strokeWidth={1.9} />
                      <span>{kb.downloading ? '下载中…' : '下载文件'}</span>
                    </button>
                  </div>

                  {kb.docDetail.content_md.trim().length > 0 ? (
                    <div className="kb-file-preview-box">
                      <div className="kb-file-preview-header">
                        <span>文本预览</span>
                        <button
                          type="button"
                          className="md-code-copy-btn"
                          onClick={() => void kb.handleCopyPreview()}
                        >
                          {kb.copiedPreview ? (
                            <>
                              <Check size={12} strokeWidth={2} />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy size={12} strokeWidth={1.75} />
                              <span>复制</span>
                            </>
                          )}
                        </button>
                      </div>
                      <pre className="kb-file-preview-pre">
                        <code>{kb.docDetail.content_md}</code>
                      </pre>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      ) : null}

      <WorkspaceDrawers
        trashOpen={kb.trashOpen} versionsOpen={kb.versionsOpen} onClose={kb.closeDrawer}
        trashedNodes={kb.trashedNodes} loadingTrash={kb.loadingTrash} trashError={kb.trashError}
        onRestoreTrash={kb.handleRestoreTrashNode} onPermanentDeleteTrash={kb.handlePermanentDeleteTrashNode}
        spaceId={kb.docDetail?.space_id ?? kb.effectiveSpaceId} pageId={kb.docDetail?.id ?? null}
        pageTitle={kb.docDetail?.title ?? ''} onRestoredVersion={kb.handleRestoredVersion}
      />

      {/* New Folder Dialog */}
      <Dialog.Root
        open={modal.kind === 'new_folder'}
        onOpenChange={(open) => {
          if (!open) kb.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                新建文件夹
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'new_folder' ? (
              <form
                onSubmit={(e) => void kb.handleCreateFolder(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="kb-new-folder-parent"
                      className="roster-dialog-label"
                    >
                      上级目录
                    </label>
                    <Select
                      id="kb-new-folder-parent"
                      ariaLabel="上级目录"
                      value={modal.parentId}
                      onChange={(nextParentId) =>
                        kb.updateNewFolderField('parentId', nextParentId)
                      }
                      options={[
                        { value: '', label: '空间根目录' },
                        ...kb.folders.map((folder) => ({
                          value: folder.id,
                          label: folder.name,
                        })),
                      ]}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="kb-new-folder-name"
                      className="roster-dialog-label"
                    >
                      文件夹名称
                    </label>
                    <input
                      id="kb-new-folder-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      onChange={(e) =>
                        kb.updateNewFolderField('name', e.target.value)
                      }
                      placeholder="例如：运维手册、架构设计"
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.name.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '创建中…' : '创建'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* New Markdown Document Dialog */}
      <Dialog.Root
        open={modal.kind === 'new_doc'}
        onOpenChange={(open) => {
          if (!open) kb.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                {modal.kind === 'new_doc' && modal.parentNodeId ? '新建子页面' : '新建 Markdown 文档'}
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'new_doc' ? (
              <form
                onSubmit={(e) => void kb.handleCreateDoc(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label htmlFor="kb-new-doc-folder" className="roster-dialog-label">
                      {kb.unifiedTree.useWorkspaceTree ? '上级节点' : '所在文件夹'}
                    </label>
                    <Select
                      id="kb-new-doc-folder"
                      ariaLabel={kb.unifiedTree.useWorkspaceTree ? '上级节点' : '所在文件夹'}
                      value={kb.unifiedTree.useWorkspaceTree ? modal.parentNodeId : modal.folderId}
                      onChange={(nextId) => kb.updateNewDocField(kb.unifiedTree.useWorkspaceTree ? 'parentNodeId' : 'folderId', nextId)}
                      options={kb.unifiedTree.useWorkspaceTree
                        ? [{ value: '', label: '工作区根目录' }, ...selectableParentNodes.map((n) => ({ value: n.id, label: n.title_cache || '未命名节点' }))]
                        : [{ value: '', label: '空间根目录' }, ...kb.folders.map((folder) => ({ value: folder.id, label: folder.name }))]}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="kb-new-doc-title"
                      className="roster-dialog-label"
                    >
                      文档标题
                    </label>
                    <input
                      id="kb-new-doc-title"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.title}
                      onChange={(e) =>
                        kb.updateNewDocField('title', e.target.value)
                      }
                      placeholder="例如：生产发布 Checklist"
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.title.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '创建中…' : '创建并编辑'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename Dialog */}
      <Dialog.Root
        open={modal.kind === 'rename'}
        onOpenChange={(open) => {
          if (!open) kb.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                {modal.kind === 'rename' && modal.target.kind === 'folder'
                  ? '重命名文件夹'
                  : '重命名文档'}
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'rename' ? (
              <form
                onSubmit={(e) => void kb.handleRenameSubmit(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="kb-rename-input"
                      className="roster-dialog-label"
                    >
                      新名称
                    </label>
                    <input
                      id="kb-rename-input"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.value}
                      onChange={(e) => kb.updateRenameValue(e.target.value)}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.value.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '保存中…' : '保存'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Confirm Dialog */}
      <Dialog.Root
        open={modal.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open) kb.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                {modal.kind === 'delete' && modal.target.kind === 'workspace_node' ? '移至回收站' : modal.kind === 'delete' && modal.target.kind === 'folder' ? '删除文件夹' : '删除文档'}
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'delete' ? (
              <>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}
                  <Dialog.Description className="roster-dialog-desc">
                    {modal.target.kind === 'workspace_node'
                      ? `确定将「${modal.target.node.title_cache || '未命名节点'}」移至回收站吗？稍后可在回收站中还原。`
                      : modal.target.kind === 'folder'
                        ? `确定删除文件夹「${modal.target.folder.name}」吗？其下子目录及文档位置将同步更新且无法撤销。`
                        : `确定删除文档「${modal.target.doc.title}」吗？删除后无法恢复。`}
                  </Dialog.Description>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="button"
                    className="roster-dialog-btn is-danger"
                    onClick={() => void kb.handleDeleteConfirm()}
                    disabled={modal.phase === 'submitting'}
                  >
                    {modal.phase === 'submitting' ? '处理中…' : modal.target.kind === 'workspace_node' ? '移至回收站' : '确认删除'}
                  </button>
                </div>
              </>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
