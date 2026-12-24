import { type RefObject, useEffect, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type FileVersionItem, type TrashedFileItem, type useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;
type DataTranslateFn = ReturnType<typeof useDataT>;

export interface UseSpacesVersionsAndTrashOptions {
  spaceSlug: string;
  activeFilePath: string | null;
  hasDirtyTextDraft: boolean;
  tRef: RefObject<TranslateFn>;
  td: DataTranslateFn;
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
  td,
  onOpenByRelPath,
  onRefreshTree,
  onError,
}: UseSpacesVersionsAndTrashOptions) {
  const versionsReqSeqRef = useRef(0);
  const versionsAbortRef = useRef<AbortController | null>(null);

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
      versionsAbortRef.current?.abort();
    };
  }, []);

  async function openVersionsDrawer(relPath: string) {
    versionsAbortRef.current?.abort();
    const controller = new AbortController();
    versionsAbortRef.current = controller;
    const reqSeq = ++versionsReqSeqRef.current;
    setVersionsPath(relPath);
    setVersionsList([]);
    setVersionsError(null);
    setLoadingVersions(true);
    try {
      const list = await apiData.listFileVersions(spaceSlug, relPath, {
        signal: controller.signal,
      });
      if (reqSeq !== versionsReqSeqRef.current) return;
      setVersionsList(list);
    } catch (err) {
      if (reqSeq !== versionsReqSeqRef.current || isAbortError(err)) return;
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
      toneToast.success(td("vault.ext.restoredToast"));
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
    setTrashOpen(true);
    setTrashError(null);
    setLoadingTrash(true);
    try {
      const list = await apiData.listTrashedFiles(spaceSlug);
      setTrashedFiles(list);
    } catch (err) {
      setTrashedFiles([]);
      setTrashError(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
    } finally {
      setLoadingTrash(false);
    }
  }

  async function handleRestoreTrashedFile(item: TrashedFileItem) {
    if (restoringTrashId) return;
    setRestoringTrashId(item.id);
    onError(null);
    try {
      await apiData.restoreFile(spaceSlug, { file_id: item.id, path: item.rel_path });
      setTrashedFiles((prev) => prev.filter((f) => f.id !== item.id));
      toneToast.success(td("vault.ext.trashRestoredToast", { path: item.rel_path }));
      onRefreshTree();
      void apiData
        .listTrashedFiles(spaceSlug)
        .then((list) => setTrashedFiles(list))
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
