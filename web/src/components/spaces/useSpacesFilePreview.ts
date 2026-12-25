import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData } from "@/lib/api-data";
import type { KBTreeEntry } from "@/lib/api-kb";
import { createAbortRegistry } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { FileEntry, GitRepository } from "@/types";
import { classifyFileKind } from "./space-utils";
import {
  type RightPanelMode,
  SHEET_PAGE_LIMIT,
  buildSyntheticFileInfo,
  entryToFileEntry,
  extractActivePreviewRelPath,
} from "./spaces-view-helpers";
import type { ActiveFilePreview } from "./SpacesFilePreview";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface SaveConflictState {
  path: string;
  localContent: string;
  serverContent: string;
  serverSha256?: string;
}

export interface UseSpacesFilePreviewOptions {
  spaceSlug: string;
  rightPanel: RightPanelMode;
  normalizedInitialPanel: RightPanelMode | null;
  initialFilePath?: string | null;
  onInitialFileHandled?: () => void;
  refineryEnabled: boolean;
  childrenByParent: Record<string, KBTreeEntry[]>;
  tRef: RefObject<TranslateFn>;
  onSetRightPanel: (panel: RightPanelMode) => void;
  onSetMobilePane: (pane: "tree" | "detail") => void;
  onToggleDir: (relPath: string) => void;
  onRevealPath: (relPath: string) => Promise<void>;
  onRefreshTree: () => void;
  onError: (msg: string | null) => void;
}

export function useSpacesFilePreview({
  spaceSlug,
  rightPanel,
  normalizedInitialPanel,
  initialFilePath,
  onInitialFileHandled,
  refineryEnabled,
  childrenByParent,
  tRef,
  onSetRightPanel,
  onSetMobilePane,
  onToggleDir,
  onRevealPath,
  onRefreshTree,
  onError,
}: UseSpacesFilePreviewOptions) {
  const [abortRegistry] = useState(() => createAbortRegistry());
  const previewReqSeqRef = useRef(0);
  const [preview, setPreview] = useState<ActiveFilePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [draftContent, setDraftContentState] = useState("");
  const draftContentRef = useRef("");
  const setDraftContent = useCallback((next: string) => {
    draftContentRef.current = next;
    setDraftContentState(next);
  }, []);
  const [saving, setSaving] = useState(false);
  const [autoEditPath, setAutoEditPath] = useState<string | null>(null);
  const [pendingNavAction, setPendingNavAction] = useState<(() => void) | null>(null);
  const [conflictState, setConflictState] = useState<SaveConflictState | null>(null);

  const cancelPreview = useCallback(() => {
    previewReqSeqRef.current += 1;
    abortRegistry.abort("preview");
    setLoadingPreview(false);
  }, [abortRegistry]);

  const clearPreview = useCallback(() => {
    cancelPreview();
    setPreview(null);
    setConflictState(null);
  }, [cancelPreview]);

  useEffect(() => {
    return () => {
      previewReqSeqRef.current += 1;
      abortRegistry.abortAll();
    };
  }, [abortRegistry, spaceSlug]);

  const loadSheetPage = useCallback(
    async (
      entry: FileEntry,
      sheet?: string,
      offset = 0,
      sha256?: string,
      refineryStatus?: string,
    ) => {
      const signal = abortRegistry.next("preview");
      const reqSeq = ++previewReqSeqRef.current;
      setLoadingPreview(true);
      onError(null);
      try {
        const data = await api.previewSheet(spaceSlug, entry.rel_path, {
          sheet,
          offset,
          limit: SHEET_PAGE_LIMIT,
          signal,
        });
        if (signal.aborted || reqSeq !== previewReqSeqRef.current) return;
        setPreview({ kind: "sheet", entry, data, offset, sha256, refineryStatus });
      } catch (err) {
        if (isAbortError(err) || signal.aborted || reqSeq !== previewReqSeqRef.current) return;
        onError(formatHumanError(err, tRef.current, "vault.sheetLoadFailed").message);
        setPreview({ kind: "binary", entry, sha256, refineryStatus });
      } finally {
        if (reqSeq === previewReqSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [abortRegistry, onError, spaceSlug, tRef],
  );

  const hasDirtyTextDraft = preview?.kind === "text" && draftContent !== preview.file.content;

  const guardDirtyNavigation = useCallback(
    (action: () => void) => {
      if (hasDirtyTextDraft) {
        setPendingNavAction(() => action);
        return;
      }
      action();
    },
    [hasDirtyTextDraft],
  );

  const openEntryDirect = useCallback(
    async (entry: KBTreeEntry, opts?: { page?: number; sheet?: string }) => {
      if (entry.is_dir || entry.kind === "folder") {
        onToggleDir(entry.rel_path);
        return;
      }
      onSetRightPanel("preview");
      onSetMobilePane("detail");
      onError(null);
      const fileEntry = entryToFileEntry(entry);
      const kind = classifyFileKind(entry.rel_path, entry.mime_type);
      const nextRefineryStatus = refineryEnabled ? entry.refinery_status : undefined;
      if (kind === "sheet") {
        await loadSheetPage(fileEntry, opts?.sheet, 0, entry.sha256, nextRefineryStatus);
        return;
      }
      if (
        kind === "image" ||
        kind === "pdf" ||
        kind === "audio" ||
        kind === "video" ||
        kind === "binary"
      ) {
        cancelPreview();
        if (kind === "pdf") {
          setPreview({
            kind: "pdf",
            entry: fileEntry,
            page: opts?.page,
            sha256: entry.sha256,
            refineryStatus: nextRefineryStatus,
          });
        } else {
          setPreview({
            kind,
            entry: fileEntry,
            sha256: entry.sha256,
            refineryStatus: nextRefineryStatus,
          });
        }
        return;
      }

      const signal = abortRegistry.next("preview");
      const reqSeq = ++previewReqSeqRef.current;
      setLoadingPreview(true);
      try {
        const fc = await api.readFile(spaceSlug, entry.rel_path, { signal });
        if (signal.aborted || reqSeq !== previewReqSeqRef.current) return;
        setPreview({
          kind: "text",
          file: fc,
          sha256: fc.sha256 || entry.sha256,
          refineryStatus: nextRefineryStatus,
        });
        setDraftContent(fc.content);
        setConflictState(null);
      } catch (err) {
        if (isAbortError(err) || signal.aborted || reqSeq !== previewReqSeqRef.current) return;
        setPreview({
          kind: "binary",
          entry: fileEntry,
          sha256: entry.sha256,
          refineryStatus: nextRefineryStatus,
        });
        onError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
      } finally {
        if (reqSeq === previewReqSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [
      abortRegistry,
      cancelPreview,
      loadSheetPage,
      onError,
      onSetMobilePane,
      onSetRightPanel,
      onToggleDir,
      refineryEnabled,
      setDraftContent,
      spaceSlug,
      tRef,
    ],
  );

  const openEntry = useCallback(
    (entry: KBTreeEntry) => {
      const currentRel = extractActivePreviewRelPath(preview);
      if (
        !(entry.is_dir || entry.kind === "folder") &&
        rightPanel === "preview" &&
        currentRel === entry.rel_path
      ) {
        return;
      }
      guardDirtyNavigation(() => {
        setAutoEditPath(null);
        void openEntryDirect(entry);
      });
    },
    [guardDirtyNavigation, openEntryDirect, preview, rightPanel],
  );

  const openByRelPath = useCallback(
    async (
      rawRelPath: string,
      opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean; page?: number; sheet?: string },
    ) => {
      const info = buildSyntheticFileInfo(rawRelPath);
      if (!info) return;
      const runOpen = async () => {
        onSetRightPanel("preview");
        setAutoEditPath(opts?.enterEdit ? info.normalized : null);
        void onRevealPath(info.normalized);
        const cached = childrenByParent[info.parentDir]?.find(
          (item) => item.rel_path === info.normalized,
        );
        const synthetic: KBTreeEntry = cached ?? {
          name: info.fileName,
          rel_path: info.normalized,
          kind: "file",
          is_dir: false,
          size_bytes: 0,
          mime_type: info.mimeType,
          updated_at: "",
        };
        await openEntryDirect(synthetic, { page: opts?.page, sheet: opts?.sheet });
      };
      if (opts?.skipDirtyCheck) {
        await runOpen();
      } else {
        guardDirtyNavigation(() => {
          void runOpen();
        });
      }
    },
    [childrenByParent, guardDirtyNavigation, onRevealPath, onSetRightPanel, openEntryDirect],
  );

  // Initial deep-linked file opening
  useEffect(() => {
    if (!initialFilePath) return;
    if (normalizedInitialPanel === "git") {
      onInitialFileHandled?.();
      return;
    }
    const info = buildSyntheticFileInfo(initialFilePath);
    if (!info) return;
    let active = true;
    const controller = new AbortController();
    const syntheticEntry: FileEntry = {
      name: info.fileName,
      rel_path: info.normalized,
      is_dir: false,
      size_bytes: 0,
      mime_type: info.mimeType,
      updated_at: "",
    };

    const loadInitial = async () => {
      onSetRightPanel("preview");
      onSetMobilePane("detail");
      void onRevealPath(info.normalized);
      const kind = classifyFileKind(info.normalized, syntheticEntry.mime_type);
      if (kind === "sheet") {
        try {
          const data = await api.previewSheet(spaceSlug, info.normalized, {
            offset: 0,
            limit: SHEET_PAGE_LIMIT,
            signal: controller.signal,
          });
          if (!active) return;
          setPreview({ kind: "sheet", entry: syntheticEntry, data, offset: 0 });
        } catch (err) {
          if (!active || isAbortError(err)) return;
          setPreview({ kind: "binary", entry: syntheticEntry });
          onError(formatHumanError(err, tRef.current, "vault.sheetLoadFailed").message);
        }
      } else if (
        kind === "image" ||
        kind === "pdf" ||
        kind === "audio" ||
        kind === "video" ||
        kind === "binary"
      ) {
        await Promise.resolve();
        if (!active) return;
        setPreview({ kind, entry: syntheticEntry });
      } else {
        try {
          const fc = await api.readFile(spaceSlug, info.normalized, { signal: controller.signal });
          if (!active) return;
          setPreview({ kind: "text", file: fc, sha256: fc.sha256 });
          setDraftContent(fc.content);
          setConflictState(null);
        } catch (err) {
          if (!active || isAbortError(err)) return;
          setPreview({ kind: "binary", entry: syntheticEntry });
          onError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
        }
      }
      if (active) onInitialFileHandled?.();
    };

    void loadInitial();
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    initialFilePath,
    normalizedInitialPanel,
    onError,
    onInitialFileHandled,
    onRevealPath,
    onSetMobilePane,
    onSetRightPanel,
    setDraftContent,
    spaceSlug,
    tRef,
  ]);

  const handleOpenGitBlob = useCallback(
    (repo: GitRepository, filePath: string) => {
      guardDirtyNavigation(() => {
        onSetRightPanel("preview");
        onSetMobilePane("detail");
        const signal = abortRegistry.next("preview");
        const reqSeq = ++previewReqSeqRef.current;
        setLoadingPreview(true);
        onError(null);
        apiData
          .readGitBlob(repo.id, filePath, repo.default_ref || undefined)
          .then((blob) => {
            if (signal.aborted || reqSeq !== previewReqSeqRef.current) return;
            setPreview({ kind: "git-blob", repo, blob });
          })
          .catch((err: unknown) => {
            if (signal.aborted || reqSeq !== previewReqSeqRef.current) return;
            onError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
          })
          .finally(() => {
            if (reqSeq === previewReqSeqRef.current) {
              setLoadingPreview(false);
            }
          });
      });
    },
    [abortRegistry, guardDirtyNavigation, onError, onSetMobilePane, onSetRightPanel, tRef],
  );

  const handleSaveFile = useCallback(
    async (opts?: { forceSha256?: string; contentOverride?: string }) => {
      if (!preview || preview.kind !== "text") return;
      const currentFile = preview.file;
      const contentToSave = opts?.contentOverride ?? draftContentRef.current;
      const expectedSha256 = opts?.forceSha256 ?? preview.sha256 ?? currentFile.sha256;
      setSaving(true);
      onError(null);
      try {
        const savedEntry = await api.writeFile(
          spaceSlug,
          currentFile.rel_path,
          contentToSave,
          expectedSha256 ? { expectedSha256 } : undefined,
        );
        setConflictState(null);
        try {
          const refreshed = await api.readFile(spaceSlug, currentFile.rel_path);
          setPreview({
            kind: "text",
            file: refreshed,
            sha256: refreshed.sha256 || savedEntry?.sha256 || preview.sha256,
            refineryStatus: refineryEnabled ? preview.refineryStatus : undefined,
          });
          setDraftContent(refreshed.content);
        } catch {
          setPreview({
            kind: "text",
            file: {
              ...currentFile,
              content: contentToSave,
              sha256: savedEntry?.sha256 || currentFile.sha256,
              size_bytes: savedEntry?.size_bytes ?? contentToSave.length,
            },
            sha256: savedEntry?.sha256 || preview.sha256,
            refineryStatus: refineryEnabled ? preview.refineryStatus : undefined,
          });
          setDraftContent(contentToSave);
        }
        onRefreshTree();
        toneToast.success(tRef.current("vault.savedToast"));
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || err.code === "CONFLICT")) {
          try {
            const latest = await api.readFile(spaceSlug, currentFile.rel_path);
            setConflictState({
              path: currentFile.rel_path,
              localContent: contentToSave,
              serverContent: latest.content,
              serverSha256: latest.sha256,
            });
            toneToast.warning(tRef.current("wiki.conflict.toast"));
            return;
          } catch {
            // Fall through to standard humanized error when latest copy cannot be fetched.
          }
        }
        onError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
      } finally {
        setSaving(false);
      }
    },
    [onError, onRefreshTree, preview, refineryEnabled, setDraftContent, spaceSlug, tRef],
  );

  const acceptServerConflict = useCallback(() => {
    if (!conflictState || !preview || preview.kind !== "text") return;
    setPreview({
      ...preview,
      file: {
        ...preview.file,
        content: conflictState.serverContent,
        sha256: conflictState.serverSha256 ?? preview.file.sha256,
      },
      sha256: conflictState.serverSha256 ?? preview.sha256,
    });
    setDraftContent(conflictState.serverContent);
    setConflictState(null);
  }, [conflictState, preview, setDraftContent]);

  const overwriteWithLocalConflict = useCallback(async () => {
    if (!conflictState) return;
    await handleSaveFile({
      forceSha256: conflictState.serverSha256 ?? "",
      contentOverride: conflictState.localContent,
    });
  }, [conflictState, handleSaveFile]);

  const saveMergedConflict = useCallback(
    async (mergedContent: string) => {
      if (!conflictState) return;
      await handleSaveFile({
        forceSha256: conflictState.serverSha256 ?? "",
        contentOverride: mergedContent,
      });
    },
    [conflictState, handleSaveFile],
  );

  const dismissConflict = useCallback(() => {
    setConflictState(null);
  }, []);

  return {
    preview,
    setPreview,
    cancelPreview,
    clearPreview,
    loadingPreview,
    draftContent,
    setDraftContent,
    saving,
    autoEditPath,
    hasDirtyTextDraft,
    pendingNavAction,
    setPendingNavAction,
    conflictState,
    acceptServerConflict,
    overwriteWithLocalConflict,
    saveMergedConflict,
    dismissConflict,
    loadSheetPage,
    openEntry,
    openByRelPath,
    handleOpenGitBlob,
    handleSaveFile,
  };
}
