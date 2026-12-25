import { useState } from "react";

import { api } from "@/api";
import type { ToneUploadFile } from "@/components/ui/file-dropzone";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { isWashableSourceFile } from "./living-kb-p1-utils";
import { formatBytes } from "./space-utils";
import {
  DEFAULT_UPLOAD_PART_SIZE,
  type UploadProgressState,
  computeUploadChunkPlan,
  normalizeRelativePath,
} from "./spaces-view-helpers";

export interface QueuedUploadItem extends ToneUploadFile {
  rawFile?: File;
  targetDir?: string;
}

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface UseSpacesUploadOptions {
  spaceSlug: string;
  t: TranslateFn;
  onExpandDir: (relPath: string) => void;
  onRefreshTree: () => void;
  onError: (msg: string | null) => void;
  onWashFile?: (relPath: string) => void;
}

export function useSpacesUpload({
  spaceSlug,
  t,
  onExpandDir,
  onRefreshTree,
  onError,
  onWashFile,
}: UseSpacesUploadOptions) {
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [uploadTargetDir, setUploadTargetDir] = useState("");
  const [uploadQueue, setUploadQueue] = useState<QueuedUploadItem[]>([]);
  const [lastUploadedWashablePath, setLastUploadedWashablePath] = useState<string | null>(null);
  const [prevSpaceSlug, setPrevSpaceSlug] = useState(spaceSlug);
  if (prevSpaceSlug !== spaceSlug) {
    setPrevSpaceSlug(spaceSlug);
    setLastUploadedWashablePath(null);
  }
  const [lastFailedUpload, setLastFailedUpload] = useState<{
    files: File[];
    targetDir: string;
  } | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState | null>(null);

  async function handleFileSelect(
    files: FileList | File[] | null,
    retryIds?: Map<File, string>,
    targetDirOverride?: string,
  ) {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    const destDir = normalizeRelativePath(targetDirOverride ?? uploadTargetDir);
    setLastFailedUpload(null);
    onError(null);

    const fileIdMap = new Map<File, string>();
    const newEntries: QueuedUploadItem[] = [];
    for (const file of list) {
      const existingId = retryIds?.get(file);
      const id = existingId ?? `${file.name}-${file.size}-${Date.now()}-${Math.random()}`;
      fileIdMap.set(file, id);
      if (!existingId) {
        newEntries.push({
          id,
          name: destDir ? `${destDir}/${file.name}` : file.name,
          size: formatBytes(file.size),
          progress: 0,
          status: "queued",
          rawFile: file,
          targetDir: destDir,
        });
      }
    }
    if (newEntries.length > 0) {
      setUploadQueue((prev) => [...newEntries, ...prev].slice(0, 12));
    }

    const failedFiles: File[] = [];
    let anySucceeded = false;

    try {
      for (const file of list) {
        const itemId = fileIdMap.get(file)!;
        const relPath = destDir ? `${destDir}/${file.name}` : file.name;
        setUploadQueue((prev) =>
          prev.map((q) =>
            q.id === itemId ? { ...q, status: "uploading", progress: 0, error: undefined } : q,
          ),
        );
        try {
          const initRes = await api.initUpload(spaceSlug, {
            path: relPath,
            size_bytes: file.size,
            mime_type: file.type || "application/octet-stream",
          });
          const plan = computeUploadChunkPlan(
            file.size,
            initRes.part_size,
            DEFAULT_UPLOAD_PART_SIZE,
          );

          for (const range of plan.ranges) {
            const chunk = file.slice(range.start, range.end);
            setUploadProgress({
              fileName: file.name,
              part: range.partIndex,
              totalParts: plan.totalParts,
              percent: range.startPct,
            });
            setUploadQueue((prev) =>
              prev.map((q) => (q.id === itemId ? { ...q, progress: range.startPct } : q)),
            );
            await api.uploadPart(spaceSlug, initRes.upload_id, range.partIndex, chunk);
            setUploadProgress({
              fileName: file.name,
              part: range.partIndex,
              totalParts: plan.totalParts,
              percent: range.donePct,
            });
            setUploadQueue((prev) =>
              prev.map((q) => (q.id === itemId ? { ...q, progress: range.donePct } : q)),
            );
          }

          await api.completeUpload(spaceSlug, initRes.upload_id);
          setUploadQueue((prev) =>
            prev.map((q) => (q.id === itemId ? { ...q, progress: 100, status: "done" } : q)),
          );
          anySucceeded = true;
          const washable = isWashableSourceFile(file.name, file.type);
          if (washable) setLastUploadedWashablePath(relPath);
          toneToast.success(
            t("vault.uploadSuccess", { name: file.name }),
            washable && onWashFile
              ? {
                  action: {
                    label: t("kbLiving.wash.uploadGuide"),
                    onClick: () => {
                      setUploadDialogOpen(false);
                      onWashFile(relPath);
                    },
                  },
                }
              : undefined,
          );
        } catch (err) {
          failedFiles.push(file);
          const msg = formatHumanError(err, t, "humanError.unknown").message;
          setUploadQueue((prev) =>
            prev.map((q) => (q.id === itemId ? { ...q, status: "error", error: msg } : q)),
          );
          onError(t("vault.uploadFailed", { error: msg }));
        }
      }
      if (anySucceeded) {
        if (destDir) onExpandDir(destDir);
        onRefreshTree();
      }
      if (failedFiles.length > 0) {
        setLastFailedUpload({ files: failedFiles, targetDir: destDir });
      }
    } finally {
      setUploadProgress(null);
    }
  }

  function handleRetryUploadItem(id: string) {
    const target = uploadQueue.find((item) => item.id === id);
    if (!target?.rawFile || uploadProgress) return;
    const retryMap = new Map<File, string>([[target.rawFile, id]]);
    void handleFileSelect([target.rawFile], retryMap, target.targetDir);
  }

  function removeUploadItem(id: string) {
    setUploadQueue((prev) => prev.filter((item) => item.id !== id));
  }

  return {
    uploadDialogOpen,
    setUploadDialogOpen,
    uploadTargetDir,
    setUploadTargetDir,
    uploadQueue,
    lastFailedUpload,
    setLastFailedUpload,
    uploadProgress,
    lastUploadedWashablePath,
    handleFileSelect,
    handleRetryUploadItem,
    removeUploadItem,
  };
}
