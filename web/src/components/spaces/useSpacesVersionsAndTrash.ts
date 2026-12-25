import { type RefObject, useEffect, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type FileVersionItem, type TrashedFileItem } from "@/lib/api-data";
import { createAbortRegistry } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface UseSpacesVersionsAndTrashOptions {
  spaceSlug: string;
  activeFilePath: string | null;
  hasDirtyTextDraft: boolean;
  tRef: RefObject<TranslateFn>;
  onOpenByRelPath: (
    rawRelPath: string,
    opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean },
  ) => Promise<void>;
  onRefreshTree: () => void;
  onError: (msg: string | null) => void;
}

export function useSpacesVersionsAndTrash({
  spaceSlug,
  activeFilePath,
  hasDirtyTextDraft,
  tRef,
  onOpenByRelPath,
  onRefreshTree,
  onError,
}: UseSpacesVersionsAndTrashOptions) {
  const [abortRegistry] = useState(() => createAbortRegistry());
  const versionsReqSeqRef = useRef(0);
  const trashReqSeqRef = useRef(0);

  const [versionsPath, setVersionsPath] = useState<string | null>(null);
  const [versionsList, setVersionsList] = useState<FileVersionItem[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);

  const [trashOpen, setTrashOpen] = useState(false);
  const [trashedFiles, setTrashedFiles] = useState<TrashedFileItem[]>([]);
  const [loadingTrash, setLoadingTrash] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [restoringTrashId, setRestoringTrashId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      versionsReqSeqRef.current += 1;
      trashReqSeqRef.current += 1;
      abortRegistry.abortAll();
    };
  }, [abortRegistry, spaceSlug]);

  async function openVersionsDrawer(relPath: string) {
    const signal = abortRegistry.next("versions");
    const reqSeq = ++versionsReqSeqRef.current;
    setVersionsPath(relPath);
    setVersionsList([]);
    setVersionsError(null);
    setLoadingVersions(true);
    try {
      const list = await apiData.listFileVersions(spaceSlug, relPath, {
        signal,
      });
      if (signal.aborted || reqSeq !== versionsReqSeqRef.current) return;
      setVersionsList(list);
    } catch (err) {
      if (signal.aborted || reqSeq !== versionsReqSeqRef.current || isAbortError(err)) return;
      setVersionsList([]);
      setVersionsError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
    } finally {
      if (reqSeq === versionsReqSeqRef.current) {
        setLoadingVersions(false);
      }
    }
  }

  async function handleRestoreVersion(version: FileVersionItem) {
    if (!versionsPath || restoringVersionId) return;
    const vid = version.id;
    setRestoringVersionId(vid);
    try {
      await apiData.restoreFile(spaceSlug, { path: versionsPath, version_id: vid });
      toneToast.success(tRef.current("vault.ext.restoredToast"));
      setVersionsPath(null);
      await onOpenByRelPath(versionsPath);
      onRefreshTree();
    } catch (err) {
      onError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
    } finally {
      setRestoringVersionId(null);
    }
  }

  async function openTrashDrawer() {
    const signal = abortRegistry.next("trash");
    const reqSeq = ++trashReqSeqRef.current;
    setTrashOpen(true);
    setTrashError(null);
    setLoadingTrash(true);
    try {
      const list = await apiData.listTrashedFiles(spaceSlug, { signal });
      if (signal.aborted || reqSeq !== trashReqSeqRef.current) return;
      setTrashedFiles(list);
    } catch (err) {
      if (signal.aborted || reqSeq !== trashReqSeqRef.current || isAbortError(err)) return;
      setTrashedFiles([]);
      setTrashError(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
    } finally {
      if (reqSeq === trashReqSeqRef.current) {
        setLoadingTrash(false);
      }
    }
  }

  async function handleRestoreTrashedFile(item: TrashedFileItem) {
    if (restoringTrashId) return;
    setRestoringTrashId(item.id);
    onError(null);
    try {
      await apiData.restoreFile(spaceSlug, { file_id: item.id, path: item.rel_path });
      setTrashedFiles((prev) => prev.filter((f) => f.id !== item.id));
      toneToast.success(tRef.current("vault.ext.trashRestoredToast", { path: item.rel_path }));
      onRefreshTree();
      const signal = abortRegistry.next("trash");
      const reqSeq = ++trashReqSeqRef.current;
      void apiData
        .listTrashedFiles(spaceSlug, { signal })
        .then((list) => {
          if (!signal.aborted && reqSeq === trashReqSeqRef.current) {
            setTrashedFiles(list);
          }
        })
        .catch(() => {});
      if (!hasDirtyTextDraft && (!activeFilePath || activeFilePath === item.rel_path)) {
        await onOpenByRelPath(item.rel_path, { skipDirtyCheck: true });
      }
    } catch (err) {
      onError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
    } finally {
      setRestoringTrashId(null);
    }
  }

  return {
    versionsPath,
    setVersionsPath,
    versionsList,
    loadingVersions,
    versionsError,
    restoringVersionId,
    openVersionsDrawer,
    handleRestoreVersion,
    trashOpen,
    setTrashOpen,
    trashedFiles,
    loadingTrash,
    trashError,
    restoringTrashId,
    openTrashDrawer,
    handleRestoreTrashedFile,
  };
}
