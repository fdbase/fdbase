import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiRequestError, humanizeApiError, listSpaceMemories } from '../api/client';
import { updateKbDocument } from '../api/endpoints';
import {
  createWorkspaceNode, duplicateWorkspaceNode, listTrashWorkspaceNodes, listWorkspaceNodes,
  permanentDeleteWorkspaceNode, reorderWorkspaceNodes, restoreWorkspaceNode, updateWorkspaceNode,
} from '../api/workspace';
import type { DocumentDetail, DocumentId, DocumentSummary, MemoryEntryView, SpaceId, TableId } from '../api/types';
import type { WorkspaceNode, WorkspaceNodeId } from '../api/workspaceTypes';
import {
  buildFileTargetUri, buildMemoryProjectionPreview, buildPageTargetUri, buildTableTargetUri,
  buildUnifiedWorkspaceTree, computeMoveReorderItems, extractDocIdFromUri, isVirtualMemoryNode,
} from '../components/workspace/workspaceTreeModel';

export type KbDrawerState = { kind: 'none' } | { kind: 'trash' } | { kind: 'versions' };

interface WsState {
  workspaceNodes: WorkspaceNode[]; trashedNodes: WorkspaceNode[];
  trashPhase: 'idle' | 'loading'; trashError: string | null;
  memoryNode: WorkspaceNode | null; memoryEntries: MemoryEntryView[];
  memoryPhase: 'idle' | 'loading'; memoryError: string | null;
  drawer: KbDrawerState;
}

const INITIAL_WS: WsState = {
  workspaceNodes: [], trashedNodes: [], trashPhase: 'idle', trashError: null,
  memoryNode: null, memoryEntries: [], memoryPhase: 'idle', memoryError: null, drawer: { kind: 'none' },
};

export function allow404<T>(err: unknown, fallback: T): T {
  if (err instanceof ApiRequestError && err.status === 404) return fallback;
  throw err;
}

export async function ensureWorkspaceNodeForDoc(
  spaceId: SpaceId, doc: DocumentDetail, nodeKind: 'page' | 'file', parentNodeId?: WorkspaceNodeId | null,
): Promise<WorkspaceNode | null> {
  const targetUri = nodeKind === 'file' ? buildFileTargetUri(spaceId, doc.id) : buildPageTargetUri(spaceId, doc.id);
  const icon = nodeKind === 'file' ? 'paperclip' : 'file-text';
  try {
    return await createWorkspaceNode(spaceId, {
      parent_id: parentNodeId ?? null, provider_plugin: 'core.workspace', node_kind: nodeKind,
      target_uri: targetUri, title_cache: doc.title, icon,
    });
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 409) {
      const existing = (await listWorkspaceNodes(spaceId)).nodes.find((n) => n.target_uri === targetUri);
      if (!existing) return null;
      return (parentNodeId && (existing.parent_id ?? null) !== parentNodeId) || existing.title_cache !== doc.title
        ? updateWorkspaceNode(existing.id, { ...(parentNodeId ? { parent_id: parentNodeId } : {}), title_cache: doc.title, icon })
        : existing;
    }
    if (err instanceof ApiRequestError && err.status === 404) return null;
    throw err;
  }
}

export async function ensureWorkspaceNodeForTable(
  spaceId: SpaceId, tableId: TableId, tableName: string, parentNodeId?: WorkspaceNodeId | null,
): Promise<WorkspaceNode | null> {
  const targetUri = buildTableTargetUri(spaceId, tableId);
  try {
    return await createWorkspaceNode(spaceId, {
      parent_id: parentNodeId ?? null, provider_plugin: 'core.tables', node_kind: 'table',
      target_uri: targetUri, title_cache: tableName, icon: 'table-2',
    });
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 409) {
      const existing = (await listWorkspaceNodes(spaceId)).nodes.find((n) => n.target_uri === targetUri);
      if (!existing) return null;
      return (parentNodeId && (existing.parent_id ?? null) !== parentNodeId) || existing.title_cache !== tableName
        ? updateWorkspaceNode(existing.id, { ...(parentNodeId ? { parent_id: parentNodeId } : {}), title_cache: tableName, icon: 'table-2' })
        : existing;
    }
    if (err instanceof ApiRequestError && err.status === 404) return null;
    throw err;
  }
}

export function useKbAutoSave<E extends { detail: DocumentDetail | null; title: string; content: string; phase: string; actionError: string | null }>(opts: {
  editor: E; isDirty: boolean; compositionTick: number;
  editorComposingRef: { current: boolean }; titleComposingRef: { current: boolean };
  setEditor: (updater: (prev: E) => E) => void;
  getDocNode: (docId: DocumentId) => WorkspaceNode | undefined;
  syncDocTitle: (docId: DocumentId, title: string, version: number) => void;
}) {
  const { editor, isDirty, compositionTick, editorComposingRef, titleComposingRef, setEditor, getDocNode, syncDocTitle } = opts;
  const autoSaveTimerRef = useRef<number | null>(null);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  useEffect(() => () => { if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current); }, []);
  const handleSaveDocument = useCallback(async (override?: { title?: string; content?: string }): Promise<boolean> => {
    while (saveInFlightRef.current) { if (!(await saveInFlightRef.current)) return false; }
    const cur = editorRef.current;
    const effectiveTitle = override?.title ?? cur.title;
    const effectiveContent = override?.content ?? cur.content;
    if (!cur.detail || (effectiveTitle === cur.detail.title && (cur.detail.kind !== 'markdown' || effectiveContent === cur.detail.content_md))) return true;
    const trimmedTitle = effectiveTitle.trim();
    if (!trimmedTitle) { setEditor((p) => ({ ...p, actionError: '文档标题不能为空。' })); return false; }
    if (autoSaveTimerRef.current !== null) { window.clearTimeout(autoSaveTimerRef.current); autoSaveTimerRef.current = null; }
    const { id: targetId, kind: targetKind, version: expectedVersion, title: prevTitle } = cur.detail;
    const nextContent = effectiveContent;
    const run = (async (): Promise<boolean> => {
      setEditor((p) => ({ ...p, phase: 'saving', actionError: null }));
      try {
        const updated = await updateKbDocument(targetId, { title: trimmedTitle, content_md: targetKind === 'markdown' ? nextContent : null, expected_version: expectedVersion });
        const apply = (p: E): E => p.detail?.id !== targetId ? p : { ...p, detail: updated, title: p.title !== effectiveTitle ? p.title : updated.title, content: p.content !== effectiveContent ? p.content : updated.content_md, phase: 'idle' };
        editorRef.current = apply(editorRef.current);
        setEditor(apply);
        if (trimmedTitle !== prevTitle) {
          const wsNode = getDocNode(targetId);
          if (wsNode && wsNode.title_cache !== updated.title) void updateWorkspaceNode(wsNode.id, { title_cache: updated.title }).catch(() => {});
          syncDocTitle(targetId, updated.title, updated.version);
        }
        return true;
      } catch (err) {
        const msg = err instanceof ApiRequestError && err.status === 409 ? '文档已被其他操作更新（版本冲突），请刷新后重试。' : humanizeApiError(err);
        setEditor((p) => ({ ...p, phase: 'idle', actionError: msg }));
        return false;
      } finally { saveInFlightRef.current = null; }
    })();
    saveInFlightRef.current = run;
    return run;
  }, [getDocNode, setEditor, syncDocTitle]);
  useEffect(() => {
    if (autoSaveTimerRef.current !== null) { window.clearTimeout(autoSaveTimerRef.current); autoSaveTimerRef.current = null; }
    if (!editor.detail || !isDirty || editor.phase === 'saving' || !editor.title.trim() || editorComposingRef.current || titleComposingRef.current) return;
    autoSaveTimerRef.current = window.setTimeout(() => { autoSaveTimerRef.current = null; if (!editorComposingRef.current && !titleComposingRef.current) void handleSaveDocument(); }, 1200);
    return () => { if (autoSaveTimerRef.current !== null) { window.clearTimeout(autoSaveTimerRef.current); autoSaveTimerRef.current = null; } };
  }, [compositionTick, editor.content, editor.detail, editor.phase, editor.title, editorComposingRef, handleSaveDocument, isDirty, titleComposingRef]);
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);
  return handleSaveDocument;
}

export function useKbWorkspace(opts: {
  effectiveSpaceId: SpaceId; documents: readonly DocumentSummary[];
  reloadSpace: (spaceId: SpaceId) => Promise<void>; flushSave: () => Promise<boolean>;
  onSelectDocRaw: (id: DocumentId | null) => void; onTreeError: (msg: string) => void; closePopovers: () => void;
}) {
  const { effectiveSpaceId, documents, reloadSpace, flushSave, onSelectDocRaw, onTreeError, closePopovers } = opts;
  const [ws, setWs] = useState<WsState>(INITIAL_WS);
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});

  const setLoadedNodes = useCallback((workspaceNodes: WorkspaceNode[], trashedNodes: WorkspaceNode[]) => {
    setWs((p) => ({ ...p, workspaceNodes, trashedNodes, trashError: null }));
  }, []);
  const syncDocTitleCache = useCallback((docId: DocumentId, title: string) => {
    setWs((p) => ({ ...p, workspaceNodes: p.workspaceNodes.map((n) => (extractDocIdFromUri(n.target_uri) === docId ? { ...n, title_cache: title } : n)) }));
  }, []);
  const clearMemoryAndVersionDrawer = useCallback(() => {
    setWs((p) => (p.memoryNode || p.drawer.kind === 'versions' ? { ...p, memoryNode: null, drawer: p.drawer.kind === 'versions' ? { kind: 'none' } : p.drawer } : p));
  }, []);
  const resetForSpaceSwitch = useCallback(() => {
    setWs((p) => ({ ...p, memoryNode: null, memoryEntries: [], memoryError: null, drawer: { kind: 'none' } }));
  }, []);

  const unifiedTree = useMemo(() => buildUnifiedWorkspaceTree(ws.workspaceNodes, ws.trashedNodes, documents), [documents, ws.trashedNodes, ws.workspaceNodes]);
  const wikiPages = useMemo(() => {
    const seen = new Set<DocumentId>();
    const pages: Array<{ id: DocumentId; title: string }> = [];
    for (const node of ws.workspaceNodes) {
      if (isVirtualMemoryNode(node) || node.node_kind !== 'page') continue;
      const docId = extractDocIdFromUri(node.target_uri);
      if (docId && !seen.has(docId)) { seen.add(docId); pages.push({ id: docId, title: node.title_cache || '未命名文档' }); }
    }
    for (const doc of documents) {
      if (doc.kind === 'markdown' && !seen.has(doc.id)) { seen.add(doc.id); pages.push({ id: doc.id, title: doc.title }); }
    }
    return pages;
  }, [documents, ws.workspaceNodes]);
  const memoryPreview = useMemo(() => (ws.memoryNode ? buildMemoryProjectionPreview(ws.memoryNode, ws.memoryEntries) : null), [ws.memoryEntries, ws.memoryNode]);

  const toggleNodeExpanded = useCallback((id: WorkspaceNodeId) => setExpandedNodes((p) => ({ ...p, [id]: !p[id] })), []);
  const expandNode = useCallback((id: WorkspaceNodeId) => setExpandedNodes((p) => ({ ...p, [id]: true })), []);

  const handleSelectMemoryNode = useCallback(async (node: WorkspaceNode) => {
    if (!isVirtualMemoryNode(node) || !effectiveSpaceId || !(await flushSave())) return;
    onSelectDocRaw(null);
    setWs((p) => ({ ...p, memoryNode: node, memoryPhase: 'loading', memoryError: null, drawer: { kind: 'none' } }));
    try {
      const entries = await listSpaceMemories(effectiveSpaceId, { limit: 200 });
      setWs((p) => ({ ...p, memoryNode: node, memoryEntries: entries, memoryPhase: 'idle', memoryError: null }));
    } catch (err) { setWs((p) => ({ ...p, memoryNode: node, memoryPhase: 'idle', memoryError: humanizeApiError(err) })); }
  }, [effectiveSpaceId, flushSave, onSelectDocRaw]);

  const handleTogglePinNode = useCallback(async (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    try {
      const updated = await updateWorkspaceNode(node.id, { is_pinned: !node.is_pinned });
      setWs((p) => ({ ...p, workspaceNodes: p.workspaceNodes.map((n) => (n.id === updated.id ? updated : n)) }));
    } catch (err) { onTreeError(humanizeApiError(err)); }
  }, [onTreeError]);

  const handleDuplicateNode = useCallback(async (node: WorkspaceNode, selectDoc: (id: DocumentId) => Promise<void>) => {
    if (isVirtualMemoryNode(node) || !effectiveSpaceId) return;
    try {
      const created = await duplicateWorkspaceNode(node.id);
      await reloadSpace(effectiveSpaceId);
      const dupDocId = extractDocIdFromUri(created.target_uri);
      if (created.node_kind === 'page' && dupDocId) await selectDoc(dupDocId);
    } catch (err) { onTreeError(humanizeApiError(err)); }
  }, [effectiveSpaceId, onTreeError, reloadSpace]);

  const handleMoveNode = useCallback(async (node: WorkspaceNode, direction: 'up' | 'down') => {
    if (isVirtualMemoryNode(node) || !effectiveSpaceId) return;
    const key: WorkspaceNodeId | 'root' = node.parent_id && unifiedTree.nodeById.has(node.parent_id) ? node.parent_id : 'root';
    const items = computeMoveReorderItems(unifiedTree.childrenByParent.get(key) ?? [], node.id, direction);
    if (!items) return;
    try {
      const res = await reorderWorkspaceNodes(effectiveSpaceId, { items });
      setWs((p) => ({ ...p, workspaceNodes: [...res.nodes, ...p.workspaceNodes.filter(isVirtualMemoryNode)] }));
    } catch (err) { onTreeError(humanizeApiError(err)); }
  }, [effectiveSpaceId, onTreeError, unifiedTree.childrenByParent, unifiedTree.nodeById]);

  const runTrashOp = useCallback(async (op: () => Promise<unknown>): Promise<boolean> => {
    if (!effectiveSpaceId) return false;
    try { await op(); await reloadSpace(effectiveSpaceId); return true; }
    catch (err) { setWs((p) => ({ ...p, trashError: humanizeApiError(err) })); return false; }
  }, [effectiveSpaceId, reloadSpace]);

  const handleRestoreTrashNode = useCallback((id: WorkspaceNodeId) => runTrashOp(() => restoreWorkspaceNode(effectiveSpaceId, id)), [effectiveSpaceId, runTrashOp]);
  const handlePermanentDeleteTrashNode = useCallback((id: WorkspaceNodeId) => runTrashOp(() => permanentDeleteWorkspaceNode(effectiveSpaceId, id)), [effectiveSpaceId, runTrashOp]);

  const openTrashDrawer = useCallback(() => {
    closePopovers();
    setWs((p) => ({ ...p, drawer: { kind: 'trash' }, trashPhase: 'loading', trashError: null }));
    if (!effectiveSpaceId) return;
    listTrashWorkspaceNodes(effectiveSpaceId)
      .then((res) => setWs((p) => ({ ...p, trashedNodes: res.nodes, trashPhase: 'idle', trashError: null })))
      .catch((err) => setWs((p) => ({ ...p, trashPhase: 'idle', trashError: humanizeApiError(err) })));
  }, [closePopovers, effectiveSpaceId]);
  const openVersionsDrawer = useCallback(async () => { closePopovers(); await flushSave(); setWs((p) => ({ ...p, drawer: { kind: 'versions' } })); }, [closePopovers, flushSave]);
  const closeDrawer = useCallback(() => setWs((p) => ({ ...p, drawer: { kind: 'none' } })), []);
  return {
    ws, unifiedTree, wikiPages, memoryPreview, expandedNodes, setLoadedNodes, syncDocTitleCache,
    clearMemoryAndVersionDrawer, resetForSpaceSwitch, toggleNodeExpanded, expandNode, handleSelectMemoryNode,
    handleTogglePinNode, handleDuplicateNode, handleMoveNode, handleRestoreTrashNode,
    handlePermanentDeleteTrashNode, openTrashDrawer, openVersionsDrawer, closeDrawer,
  };
}
