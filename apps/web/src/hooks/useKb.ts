import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { humanizeApiError } from '../api/client';
import {
  createKbDocument,
  createKbFolder,
  deleteKbDocument,
  deleteKbFolder,
  downloadKbDocument,
  getKbDocument,
  listKbDocuments,
  listKbFolders,
  searchKb,
  updateKbDocument,
  updateKbFolder,
  uploadKbFile,
} from '../api/endpoints';
import type {
  DocumentDetail,
  DocumentId,
  DocumentSummary,
  FolderId,
  FolderSummary,
  KbSearchHit,
  SpaceId,
} from '../api/types';
import { useAppRealtime, useAppWorkspace } from '../state/app-store';

/* ==========================================================================
   Types
   ========================================================================== */

export type KbAsyncPhase =
  | 'idle'
  | 'loading'
  | 'saving'
  | 'uploading'
  | 'downloading';

export type KbEditorMode = 'edit' | 'preview';

export type KbPopoverState =
  | { kind: 'none' }
  | { kind: 'add_menu' }
  | { kind: 'row_menu'; key: string };

export type KbModalTarget =
  | { kind: 'folder'; folder: FolderSummary }
  | { kind: 'document'; doc: DocumentSummary };

export type KbModalState =
  | { kind: 'none' }
  | {
      kind: 'new_folder';
      parentId: FolderId | '';
      name: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'new_doc';
      folderId: FolderId | '';
      title: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'rename';
      target: KbModalTarget;
      value: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'delete';
      target: KbModalTarget;
      phase: 'idle' | 'submitting';
      error: string | null;
    };

interface KbTreeState {
  folders: FolderSummary[];
  documents: DocumentSummary[];
  phase: 'idle' | 'loading' | 'uploading';
  error: string | null;
}

interface KbSearchState {
  mode: 'closed' | 'open';
  input: string;
  effective: string;
  hits: KbSearchHit[];
  phase: 'idle' | 'searching';
}

interface KbEditorState {
  detail: DocumentDetail | null;
  title: string;
  content: string;
  mode: KbEditorMode;
  phase: KbAsyncPhase;
  loadError: string | null;
  actionError: string | null;
  copyStatus: 'idle' | 'copied';
}

export interface UseKbOptions {
  selectedDocumentId: DocumentId | null;
  onSelectDocument: (id: DocumentId | null) => void;
}

/* ==========================================================================
   Helpers
   ========================================================================== */

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDateShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function getDownloadFilename(doc: DocumentDetail | DocumentSummary): string {
  if (doc.kind === 'markdown') {
    const base = doc.title.trim() || 'document';
    return base.toLowerCase().endsWith('.md') ? base : `${base}.md`;
  }
  return doc.title.trim() || 'file';
}

/* ==========================================================================
   useKb Hook
   ========================================================================== */

export function useKb({ selectedDocumentId, onSelectDocument }: UseKbOptions) {
  const { spaces } = useAppWorkspace();
  const { resyncEpoch } = useAppRealtime();

  const defaultSpaceId = useMemo<SpaceId>(() => {
    const found = spaces.find((s) => s.is_default) ?? spaces[0];
    return found?.id ?? '';
  }, [spaces]);

  const [activeSpaceId, setActiveSpaceId] = useState<SpaceId>('');

  useEffect(() => {
    if (!activeSpaceId && defaultSpaceId) {
      setActiveSpaceId(defaultSpaceId);
    }
  }, [activeSpaceId, defaultSpaceId]);

  const effectiveSpaceId = activeSpaceId || defaultSpaceId;

  const [tree, setTree] = useState<KbTreeState>({
    folders: [],
    documents: [],
    phase: 'idle',
    error: null,
  });

  const [expandedFolders, setExpandedFolders] = useState<
    Record<FolderId, boolean>
  >({});

  const [search, setSearch] = useState<KbSearchState>({
    mode: 'closed',
    input: '',
    effective: '',
    hits: [],
    phase: 'idle',
  });

  const [editor, setEditor] = useState<KbEditorState>({
    detail: null,
    title: '',
    content: '',
    mode: 'edit',
    phase: 'idle',
    loadError: null,
    actionError: null,
    copyStatus: 'idle',
  });

  const [popover, setPopover] = useState<KbPopoverState>({ kind: 'none' });
  const [modal, setModal] = useState<KbModalState>({ kind: 'none' });

  const searchComposingRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const editorComposingRef = useRef(false);
  const titleComposingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetFolderRef = useRef<FolderId | undefined>(undefined);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Fetch folders and documents for the active space
  const loadSpaceTree = useCallback(
    async (spaceId: SpaceId, signal?: AbortSignal) => {
      if (!spaceId) return;
      setTree((prev) => ({ ...prev, phase: 'loading', error: null }));
      try {
        const [folderList, docList] = await Promise.all([
          listKbFolders(spaceId, signal),
          listKbDocuments(spaceId, undefined, signal),
        ]);
        if (signal?.aborted) return;
        setTree({
          folders: folderList,
          documents: docList,
          phase: 'idle',
          error: null,
        });
      } catch (err) {
        if (signal?.aborted) return;
        setTree((prev) => ({
          ...prev,
          phase: 'idle',
          error: humanizeApiError(err),
        }));
      }
    },
    [],
  );

  useEffect(() => {
    if (!effectiveSpaceId) return;
    const controller = new AbortController();
    void loadSpaceTree(effectiveSpaceId, controller.signal);
    return () => controller.abort();
  }, [effectiveSpaceId, loadSpaceTree]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) {
      return;
    }
    lastResyncEpochRef.current = resyncEpoch;
    if (!effectiveSpaceId) return;
    const controller = new AbortController();
    void loadSpaceTree(effectiveSpaceId, controller.signal);
    return () => controller.abort();
  }, [effectiveSpaceId, loadSpaceTree, resyncEpoch]);

  const reloadWorkspace = useCallback(async () => {
    if (!effectiveSpaceId) return;
    await loadSpaceTree(effectiveSpaceId);
  }, [effectiveSpaceId, loadSpaceTree]);

  // Fetch selected document detail
  useEffect(() => {
    if (!selectedDocumentId) {
      setEditor((prev) => ({
        ...prev,
        detail: null,
        title: '',
        content: '',
        phase: 'idle',
        loadError: null,
        actionError: null,
      }));
      return;
    }

    const controller = new AbortController();
    setEditor((prev) => ({
      ...prev,
      phase: 'loading',
      loadError: null,
      actionError: null,
    }));

    getKbDocument(selectedDocumentId, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        setEditor((prev) => ({
          ...prev,
          detail,
          title: detail.title,
          content: detail.content_md,
          phase: 'idle',
        }));
        if (detail.space_id && detail.space_id !== effectiveSpaceId) {
          setActiveSpaceId(detail.space_id);
        }
        if (detail.folder_id) {
          setExpandedFolders((prev) => ({
            ...prev,
            [detail.folder_id as FolderId]: true,
          }));
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setEditor((prev) => ({
          ...prev,
          phase: 'idle',
          loadError: humanizeApiError(err),
        }));
      });

    return () => controller.abort();
  }, [effectiveSpaceId, selectedDocumentId]);

  // Focus search input when toggled open; clear query when closed
  useEffect(() => {
    if (search.mode === 'open') {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setSearch((prev) =>
        prev.input || prev.effective || prev.hits.length > 0
          ? {
              ...prev,
              input: '',
              effective: '',
              hits: [],
              phase: 'idle',
            }
          : prev,
      );
    }
  }, [search.mode]);

  // Debounced live PG17 hybrid CJK/English search
  useEffect(() => {
    const q = search.effective.trim();
    if (search.mode !== 'open' || !q) {
      setSearch((prev) =>
        prev.hits.length > 0 || prev.phase !== 'idle'
          ? { ...prev, hits: [], phase: 'idle' }
          : prev,
      );
      return;
    }

    const controller = new AbortController();
    setSearch((prev) => ({ ...prev, phase: 'searching' }));
    const timer = window.setTimeout(() => {
      searchKb(q, effectiveSpaceId || undefined, 30, controller.signal)
        .then((hits) => {
          if (!controller.signal.aborted) {
            setSearch((prev) => ({ ...prev, hits, phase: 'idle' }));
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearch((prev) => ({ ...prev, hits: [], phase: 'idle' }));
          }
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [effectiveSpaceId, search.effective, search.mode]);

  const isDirty = useMemo(() => {
    if (!editor.detail) return false;
    if (editor.title !== editor.detail.title) return true;
    if (
      editor.detail.kind === 'markdown' &&
      editor.content !== editor.detail.content_md
    ) {
      return true;
    }
    return false;
  }, [editor.content, editor.detail, editor.title]);

  const handleSaveDocument = useCallback(async () => {
    if (!editor.detail || editor.phase === 'saving' || !isDirty) return;
    const trimmedTitle = editor.title.trim();
    if (!trimmedTitle) {
      setEditor((prev) => ({ ...prev, actionError: '文档标题不能为空。' }));
      return;
    }

    const targetId = editor.detail.id;
    const targetKind = editor.detail.kind;
    const nextContent = editor.content;

    setEditor((prev) => ({ ...prev, phase: 'saving', actionError: null }));
    try {
      const updated = await updateKbDocument(targetId, {
        title: trimmedTitle,
        content_md: targetKind === 'markdown' ? nextContent : null,
      });
      setEditor((prev) => ({
        ...prev,
        detail: updated,
        title: updated.title,
        content: updated.content_md,
        phase: 'idle',
      }));
      if (effectiveSpaceId) {
        void loadSpaceTree(effectiveSpaceId);
      }
    } catch (err) {
      setEditor((prev) => ({
        ...prev,
        phase: 'idle',
        actionError: humanizeApiError(err),
      }));
    }
  }, [
    editor.content,
    editor.detail,
    editor.phase,
    editor.title,
    effectiveSpaceId,
    isDirty,
    loadSpaceTree,
  ]);

  // Global Cmd+S / Ctrl+S shortcut for active document (IME-safe)
  useEffect(() => {
    if (!editor.detail) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        editorComposingRef.current ||
        titleComposingRef.current
      ) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 's'
      ) {
        event.preventDefault();
        void handleSaveDocument();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editor.detail, handleSaveDocument]);

  const handleDownload = useCallback(
    async (doc: DocumentDetail | DocumentSummary) => {
      if (editor.phase === 'downloading') return;
      setEditor((prev) => ({
        ...prev,
        phase: 'downloading',
        actionError: null,
      }));
      try {
        await downloadKbDocument(doc.id, getDownloadFilename(doc));
        setEditor((prev) => ({ ...prev, phase: 'idle' }));
      } catch (err) {
        setEditor((prev) => ({
          ...prev,
          phase: 'idle',
          actionError: humanizeApiError(err),
        }));
      }
    },
    [editor.phase],
  );

  const handleTriggerUpload = useCallback((folderId?: FolderId) => {
    uploadTargetFolderRef.current = folderId;
    setPopover({ kind: 'none' });
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !effectiveSpaceId) return;

      setTree((prev) => ({ ...prev, phase: 'uploading', error: null }));
      try {
        const uploaded = await uploadKbFile(
          effectiveSpaceId,
          file,
          uploadTargetFolderRef.current,
        );
        if (uploaded.folder_id) {
          setExpandedFolders((prev) => ({
            ...prev,
            [uploaded.folder_id as FolderId]: true,
          }));
        }
        await loadSpaceTree(effectiveSpaceId);
        onSelectDocument(uploaded.id);
      } catch (err) {
        setTree((prev) => ({
          ...prev,
          phase: 'idle',
          error: humanizeApiError(err),
        }));
      }
    },
    [effectiveSpaceId, loadSpaceTree, onSelectDocument],
  );

  // Modal openers & field updaters
  const closeModal = useCallback(() => {
    setModal({ kind: 'none' });
  }, []);

  const openNewFolderModal = useCallback((parentId: FolderId | '' = '') => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'new_folder',
      parentId,
      name: '',
      phase: 'idle',
      error: null,
    });
  }, []);

  const openNewDocModal = useCallback((folderId: FolderId | '' = '') => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'new_doc',
      folderId,
      title: '',
      phase: 'idle',
      error: null,
    });
  }, []);

  const openRenameModal = useCallback((target: KbModalTarget) => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'rename',
      target,
      value: target.kind === 'folder' ? target.folder.name : target.doc.title,
      phase: 'idle',
      error: null,
    });
  }, []);

  const openDeleteModal = useCallback((target: KbModalTarget) => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'delete',
      target,
      phase: 'idle',
      error: null,
    });
  }, []);

  const updateNewFolderField = useCallback(
    (field: 'parentId' | 'name', value: string) => {
      setModal((prev) =>
        prev.kind === 'new_folder' ? { ...prev, [field]: value } : prev,
      );
    },
    [],
  );

  const updateNewDocField = useCallback(
    (field: 'folderId' | 'title', value: string) => {
      setModal((prev) =>
        prev.kind === 'new_doc' ? { ...prev, [field]: value } : prev,
      );
    },
    [],
  );

  const updateRenameValue = useCallback((value: string) => {
    setModal((prev) => (prev.kind === 'rename' ? { ...prev, value } : prev));
  }, []);

  const handleCreateFolder = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'new_folder') return;
      if (!effectiveSpaceId || !modal.name.trim() || modal.phase === 'submitting') {
        return;
      }

      const trimmedName = modal.name.trim();
      const parentId = modal.parentId || null;

      setModal((prev) =>
        prev.kind === 'new_folder'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const created = await createKbFolder({
          space_id: effectiveSpaceId,
          parent_id: parentId,
          name: trimmedName,
        });
        if (created.parent_id) {
          setExpandedFolders((prev) => ({
            ...prev,
            [created.parent_id as FolderId]: true,
          }));
        }
        setExpandedFolders((prev) => ({ ...prev, [created.id]: true }));
        setModal({ kind: 'none' });
        await loadSpaceTree(effectiveSpaceId);
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'new_folder'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadSpaceTree, modal],
  );

  const handleCreateDoc = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'new_doc') return;
      if (!effectiveSpaceId || !modal.title.trim() || modal.phase === 'submitting') {
        return;
      }

      const trimmedTitle = modal.title.trim();
      const folderId = modal.folderId || null;

      setModal((prev) =>
        prev.kind === 'new_doc'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const created = await createKbDocument({
          space_id: effectiveSpaceId,
          folder_id: folderId,
          title: trimmedTitle,
          content_md: `# ${trimmedTitle}\n\n`,
        });
        if (created.folder_id) {
          setExpandedFolders((prev) => ({
            ...prev,
            [created.folder_id as FolderId]: true,
          }));
        }
        setModal({ kind: 'none' });
        setEditor((prev) => ({ ...prev, mode: 'edit' }));
        await loadSpaceTree(effectiveSpaceId);
        onSelectDocument(created.id);
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'new_doc'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadSpaceTree, modal, onSelectDocument],
  );

  const handleRenameSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'rename') return;
      if (!modal.value.trim() || modal.phase === 'submitting') return;

      const trimmed = modal.value.trim();
      const target = modal.target;

      setModal((prev) =>
        prev.kind === 'rename'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        if (target.kind === 'folder') {
          await updateKbFolder(target.folder.id, { name: trimmed });
        } else {
          const updated = await updateKbDocument(target.doc.id, {
            title: trimmed,
          });
          setEditor((prev) =>
            prev.detail?.id === updated.id
              ? { ...prev, detail: updated, title: updated.title }
              : prev,
          );
        }
        setModal({ kind: 'none' });
        if (effectiveSpaceId) {
          await loadSpaceTree(effectiveSpaceId);
        }
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'rename'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadSpaceTree, modal],
  );

  const handleDeleteConfirm = useCallback(async () => {
    if (modal.kind !== 'delete') return;
    if (modal.phase === 'submitting') return;

    const target = modal.target;
    setModal((prev) =>
      prev.kind === 'delete'
        ? { ...prev, phase: 'submitting', error: null }
        : prev,
    );
    try {
      if (target.kind === 'folder') {
        await deleteKbFolder(target.folder.id);
      } else {
        await deleteKbDocument(target.doc.id);
        if (selectedDocumentId === target.doc.id) {
          onSelectDocument(null);
        }
      }
      setModal({ kind: 'none' });
      if (effectiveSpaceId) {
        await loadSpaceTree(effectiveSpaceId);
      }
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'delete'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [
    effectiveSpaceId,
    loadSpaceTree,
    modal,
    onSelectDocument,
    selectedDocumentId,
  ]);

  // Editor & search interaction callbacks
  const handleSelectSpace = useCallback(
    (spaceId: SpaceId) => {
      setActiveSpaceId(spaceId);
      onSelectDocument(null);
    },
    [onSelectDocument],
  );

  const toggleFolderExpanded = useCallback((folderId: FolderId) => {
    setExpandedFolders((prev) => ({
      ...prev,
      [folderId]: !prev[folderId],
    }));
  }, []);

  const setAddMenuOpen = useCallback((open: boolean) => {
    setPopover((prev) =>
      open
        ? { kind: 'add_menu' }
        : prev.kind === 'add_menu'
          ? { kind: 'none' }
          : prev,
    );
  }, []);

  const setRowMenuOpen = useCallback((key: string, open: boolean) => {
    setPopover((prev) =>
      open
        ? { kind: 'row_menu', key }
        : prev.kind === 'row_menu' && prev.key === key
          ? { kind: 'none' }
          : prev,
    );
  }, []);

  const toggleSearch = useCallback(() => {
    setSearch((prev) => ({
      ...prev,
      mode: prev.mode === 'open' ? 'closed' : 'open',
    }));
  }, []);

  const handleSearchInputChange = useCallback((value: string) => {
    setSearch((prev) => ({
      ...prev,
      input: value,
      effective: searchComposingRef.current ? prev.effective : value,
    }));
  }, []);

  const handleSearchCompositionStart = useCallback(() => {
    searchComposingRef.current = true;
  }, []);

  const handleSearchCompositionEnd = useCallback((value: string) => {
    searchComposingRef.current = false;
    setSearch((prev) => ({ ...prev, effective: value }));
  }, []);

  const clearSearch = useCallback(() => {
    setSearch((prev) => ({ ...prev, input: '', effective: '' }));
    searchInputRef.current?.focus();
  }, []);

  const setEditTitle = useCallback((title: string) => {
    setEditor((prev) => ({ ...prev, title }));
  }, []);

  const setEditContent = useCallback((content: string) => {
    setEditor((prev) => ({ ...prev, content }));
  }, []);

  const setEditorMode = useCallback((mode: KbEditorMode) => {
    setEditor((prev) => ({ ...prev, mode }));
  }, []);

  const handleTitleCompositionStart = useCallback(() => {
    titleComposingRef.current = true;
  }, []);

  const handleTitleCompositionEnd = useCallback(() => {
    titleComposingRef.current = false;
  }, []);

  const handleTitleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (
        titleComposingRef.current ||
        e.nativeEvent.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        void handleSaveDocument();
      }
    },
    [handleSaveDocument],
  );

  const handleEditorCompositionStart = useCallback(() => {
    editorComposingRef.current = true;
  }, []);

  const handleEditorCompositionEnd = useCallback(() => {
    editorComposingRef.current = false;
  }, []);

  const handleEditorKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        editorComposingRef.current ||
        e.nativeEvent.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSaveDocument();
      }
    },
    [handleSaveDocument],
  );

  const handleCopyPreview = useCallback(async () => {
    if (!editor.detail?.content_md) return;
    try {
      await navigator.clipboard.writeText(editor.detail.content_md);
      setEditor((prev) => ({ ...prev, copyStatus: 'copied' }));
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setEditor((prev) => ({ ...prev, copyStatus: 'idle' }));
      }, 1800);
    } catch {
      // Ignore clipboard permission errors.
    }
  }, [editor.detail?.content_md]);

  // Derived tree maps & breadcrumb
  const folderById = useMemo(() => {
    const map = new Map<FolderId, FolderSummary>();
    for (const f of tree.folders) map.set(f.id, f);
    return map;
  }, [tree.folders]);

  const childFoldersByParent = useMemo(() => {
    const map = new Map<FolderId | 'root', FolderSummary[]>();
    for (const folder of tree.folders) {
      const key =
        folder.parent_id && folderById.has(folder.parent_id)
          ? folder.parent_id
          : 'root';
      const bucket = map.get(key);
      if (bucket) {
        bucket.push(folder);
      } else {
        map.set(key, [folder]);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    }
    return map;
  }, [folderById, tree.folders]);

  const docsByFolder = useMemo(() => {
    const map = new Map<FolderId | 'root', DocumentSummary[]>();
    for (const doc of tree.documents) {
      const key =
        doc.folder_id && folderById.has(doc.folder_id)
          ? doc.folder_id
          : 'root';
      const bucket = map.get(key);
      if (bucket) {
        bucket.push(doc);
      } else {
        map.set(key, [doc]);
      }
    }
    return map;
  }, [folderById, tree.documents]);

  const activeSpaceName = useMemo(() => {
    const targetId = editor.detail?.space_id ?? effectiveSpaceId;
    return spaces.find((s) => s.id === targetId)?.name ?? '默认空间';
  }, [editor.detail?.space_id, effectiveSpaceId, spaces]);

  const docBreadcrumb = useMemo(() => {
    const parts: string[] = [activeSpaceName];
    if (!editor.detail?.folder_id) return parts;
    const chain: string[] = [];
    let cursor: FolderId | null | undefined = editor.detail.folder_id;
    const seen = new Set<FolderId>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const folder = folderById.get(cursor);
      if (!folder) break;
      chain.unshift(folder.name);
      cursor = folder.parent_id;
    }
    return [...parts, ...chain];
  }, [activeSpaceName, editor.detail?.folder_id, folderById]);

  return {
    spaces,
    effectiveSpaceId,
    handleSelectSpace,
    reloadWorkspace,

    // Tree
    folders: tree.folders,
    documents: tree.documents,
    loadingTree: tree.phase === 'loading',
    uploading: tree.phase === 'uploading',
    treeError: tree.error,
    expandedFolders,
    toggleFolderExpanded,
    childFoldersByParent,
    docsByFolder,

    // Search
    searchOpen: search.mode === 'open',
    searchInput: search.input,
    effectiveSearch: search.effective,
    searchHits: search.hits,
    searching: search.phase === 'searching',
    searchInputRef,
    toggleSearch,
    handleSearchInputChange,
    handleSearchCompositionStart,
    handleSearchCompositionEnd,
    clearSearch,

    // Editor & Document Detail
    docDetail: editor.detail,
    loadingDoc: editor.phase === 'loading',
    saving: editor.phase === 'saving',
    downloading: editor.phase === 'downloading',
    docError: editor.loadError,
    saveError: editor.actionError,
    editTitle: editor.title,
    editContent: editor.content,
    editorMode: editor.mode,
    copiedPreview: editor.copyStatus === 'copied',
    isDirty,
    docBreadcrumb,
    setEditTitle,
    setEditContent,
    setEditorMode,
    handleSaveDocument,
    handleDownload,
    handleCopyPreview,
    handleTitleCompositionStart,
    handleTitleCompositionEnd,
    handleTitleKeyDown,
    handleEditorCompositionStart,
    handleEditorCompositionEnd,
    handleEditorKeyDown,

    // File upload
    fileInputRef,
    handleTriggerUpload,
    handleFileInputChange,

    // Popovers
    addMenuOpen: popover.kind === 'add_menu',
    openMenuKey: popover.kind === 'row_menu' ? popover.key : null,
    setAddMenuOpen,
    setRowMenuOpen,

    // Modals
    modal,
    closeModal,
    openNewFolderModal,
    openNewDocModal,
    openRenameModal,
    openDeleteModal,
    updateNewFolderField,
    updateNewDocField,
    updateRenameValue,
    handleCreateFolder,
    handleCreateDoc,
    handleRenameSubmit,
    handleDeleteConfirm,
  };
}
