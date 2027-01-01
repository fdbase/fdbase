import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiRequestError, humanizeApiError } from '../api/client';
import { createKbDocument, createTable, deleteKbDocument } from '../api/endpoints';
import { createWorkspaceNode, deleteWorkspaceNode } from '../api/workspace';
import {
  buildFallbackWorkspaceCreateOptions, DEFAULT_BLANK_PAGE_TITLE, DEFAULT_BLANK_TABLE_NAME,
  fetchWorkspaceCreateOptionsWithFallback, isDefaultUntitledPageTitle,
} from '../api/workspaceCreateDefaults';
import type { DocumentDetail, DocumentId, FolderId, SpaceId, TableId } from '../api/types';
import type {
  WorkspaceCreateNodeOption, WorkspaceCreateOptionsResponse,
  WorkspaceNode, WorkspaceNodeId, WorkspacePageTemplate,
} from '../api/workspaceTypes';
import { ensureWorkspaceNodeForDoc, ensureWorkspaceNodeForTable } from './useKbWorkspace';

export type WorkspaceCreatePhase = 'idle' | 'creating_page' | 'creating_table' | 'creating_extension' | 'converting_table';
interface WorkspaceCreateState { phase: WorkspaceCreatePhase; error: string | null; }

export interface UseWorkspaceCreateOptions {
  effectiveSpaceId: SpaceId;
  tablesEnabled: boolean;
  pluginsVersion: string;
  flushSave: () => Promise<boolean>;
  reloadSpace: (spaceId: SpaceId) => Promise<void>;
  expandNode: (nodeId: WorkspaceNodeId) => void;
  expandFolder: (folderId: FolderId) => void;
  closePopovers: () => void;
  onSelectDocument: (id: DocumentId | null) => void;
  onSelectTable?: (tableId: TableId) => void;
  onEnterEditMode: () => void;
}

const createResourceSlug = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function resolveTemplateTitle(currentTitle: string, template: WorkspacePageTemplate): string {
  return isDefaultUntitledPageTitle(currentTitle)
    ? (template.suggested_title_zh || template.suggested_title_en || DEFAULT_BLANK_PAGE_TITLE)
    : currentTitle;
}

export function useWorkspaceCreate({
  effectiveSpaceId, tablesEnabled, pluginsVersion, flushSave, reloadSpace,
  expandNode, expandFolder, closePopovers, onSelectDocument, onSelectTable, onEnterEditMode,
}: UseWorkspaceCreateOptions) {
  const [options, setOptions] = useState<WorkspaceCreateOptionsResponse>(() =>
    buildFallbackWorkspaceCreateOptions({ tablesEnabled }),
  );
  const [createState, setCreateState] = useState<WorkspaceCreateState>({ phase: 'idle', error: null });
  const [pendingFocusDocId, setPendingFocusDocId] = useState<DocumentId | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchWorkspaceCreateOptionsWithFallback(effectiveSpaceId, { tablesEnabled, signal: controller.signal })
      .then((res) => { if (!controller.signal.aborted) setOptions(res); })
      .catch(() => { if (!controller.signal.aborted) setOptions(buildFallbackWorkspaceCreateOptions({ tablesEnabled })); });
    return () => controller.abort();
  }, [effectiveSpaceId, pluginsVersion, tablesEnabled]);

  const busy = createState.phase !== 'idle';
  const extensionOptions = useMemo(
    () => options.node_types.filter((opt) => opt.group === 'extension'),
    [options.node_types],
  );
  const dismissCreateError = useCallback(() => setCreateState((p) => (p.error ? { ...p, error: null } : p)), []);
  const consumePendingFocusDocId = useCallback((docId: DocumentId) => setPendingFocusDocId((p) => (p === docId ? null : p)), []);

  const createInstantBlankPage = useCallback(async (parentNodeId?: WorkspaceNodeId | null, folderId?: FolderId | null) => {
    if (!effectiveSpaceId || busy) return null;
    closePopovers();
    setCreateState({ phase: 'creating_page', error: null });
    try {
      if (!(await flushSave())) { setCreateState({ phase: 'idle', error: null }); return null; }
      const created = await createKbDocument({
        space_id: effectiveSpaceId, folder_id: folderId ?? null,
        title: DEFAULT_BLANK_PAGE_TITLE, content_md: '',
      });
      await ensureWorkspaceNodeForDoc(effectiveSpaceId, created, 'page', parentNodeId ?? null);
      if (created.folder_id) expandFolder(created.folder_id);
      if (parentNodeId) expandNode(parentNodeId);
      onEnterEditMode();
      await reloadSpace(effectiveSpaceId);
      setPendingFocusDocId(created.id);
      onSelectDocument(created.id);
      setCreateState({ phase: 'idle', error: null });
      return created;
    } catch (err) {
      setCreateState({ phase: 'idle', error: humanizeApiError(err) });
      return null;
    }
  }, [busy, closePopovers, effectiveSpaceId, expandFolder, expandNode, flushSave, onEnterEditMode, onSelectDocument, reloadSpace]);

  const createInstantTable = useCallback(async (parentNodeId?: WorkspaceNodeId | null, preferredName?: string) => {
    if (!effectiveSpaceId || !onSelectTable || !tablesEnabled || busy) return null;
    closePopovers();
    setCreateState({ phase: 'creating_table', error: null });
    try {
      if (!(await flushSave())) { setCreateState({ phase: 'idle', error: null }); return null; }
      const created = await createTable({ space_id: effectiveSpaceId, name: (preferredName ?? '').trim() || DEFAULT_BLANK_TABLE_NAME });
      await ensureWorkspaceNodeForTable(effectiveSpaceId, created.table.id, created.table.name, parentNodeId ?? null);
      if (parentNodeId) expandNode(parentNodeId);
      await reloadSpace(effectiveSpaceId);
      setCreateState({ phase: 'idle', error: null });
      onSelectTable(created.table.id);
      return created;
    } catch (err) {
      setCreateState({ phase: 'idle', error: humanizeApiError(err) });
      return null;
    }
  }, [busy, closePopovers, effectiveSpaceId, expandNode, flushSave, onSelectTable, reloadSpace, tablesEnabled]);

  const createExtensionNode = useCallback(async (option: WorkspaceCreateNodeOption, parentNodeId?: WorkspaceNodeId | null) => {
    if (!effectiveSpaceId || busy) return null;
    closePopovers();
    setCreateState({ phase: 'creating_extension', error: null });
    try {
      const created = await createWorkspaceNode(effectiveSpaceId, {
        parent_id: parentNodeId ?? null, provider_plugin: option.provider_plugin, node_kind: option.node_kind,
        target_uri: `fdb://${effectiveSpaceId}/${option.node_kind}/${createResourceSlug()}`,
        title_cache: option.title_zh || option.title_en, icon: option.icon || 'puzzle',
      });
      if (parentNodeId) expandNode(parentNodeId);
      await reloadSpace(effectiveSpaceId);
      setCreateState({ phase: 'idle', error: null });
      return created;
    } catch (err) {
      setCreateState({ phase: 'idle', error: humanizeApiError(err) });
      return null;
    }
  }, [busy, closePopovers, effectiveSpaceId, expandNode, reloadSpace]);

  const convertBlankPageToTable = useCallback(async (doc: DocumentDetail, docNode: WorkspaceNode | undefined) => {
    if (!effectiveSpaceId || !onSelectTable || !tablesEnabled || busy) return null;
    setCreateState({ phase: 'converting_table', error: null });
    const parentNodeId = docNode?.parent_id ?? null;
    const tableName = isDefaultUntitledPageTitle(doc.title) ? DEFAULT_BLANK_TABLE_NAME : doc.title.trim();
    try {
      const created = await createTable({ space_id: effectiveSpaceId, name: tableName });
      await ensureWorkspaceNodeForTable(effectiveSpaceId, created.table.id, created.table.name, parentNodeId);
      if (docNode) {
        try { await deleteWorkspaceNode(docNode.id); }
        catch (delErr) {
          if (delErr instanceof ApiRequestError && delErr.status === 404) await deleteKbDocument(doc.id);
          else throw delErr;
        }
      } else {
        await deleteKbDocument(doc.id);
      }
      onSelectDocument(null);
      await reloadSpace(effectiveSpaceId);
      setCreateState({ phase: 'idle', error: null });
      onSelectTable(created.table.id);
      return created;
    } catch (err) {
      setCreateState({ phase: 'idle', error: humanizeApiError(err) });
      return null;
    }
  }, [busy, effectiveSpaceId, onSelectDocument, onSelectTable, reloadSpace, tablesEnabled]);

  return {
    nodeTypes: options.node_types, extensionOptions, pageTemplates: options.page_templates,
    createPhase: createState.phase, createBusy: busy, createError: createState.error,
    pendingFocusDocId, dismissCreateError, consumePendingFocusDocId,
    createInstantBlankPage, createInstantTable, createExtensionNode, convertBlankPageToTable,
  };
}
