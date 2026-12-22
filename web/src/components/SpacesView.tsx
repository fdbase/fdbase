import {
  Briefcase,
  Download,
  ExternalLink,
  FileAudio,
  FileImage,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  FolderInput,
  FolderPlus,
  Link2,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneContextMenu } from "@/components/ui/context-menu";
import { ToneDialog } from "@/components/ui/dialog";
import type { ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { ToneProgressiveBlur } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneSelect } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiData, type FileVersionItem, type TrashedFileItem, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { FileEntry, ProjectItem, SpaceSummary } from "@/types";
import {
  buildFileFdbUri,
  classifyFileKind,
  formatBytes,
  isSpreadsheetFile,
} from "./spaces/space-utils";
import { type ActiveFilePreview, SpacesFilePreview } from "./spaces/SpacesFilePreview";
import { SpacesSearchBar } from "./spaces/SpacesSearchBar";

const CollabDrawer = lazy(() =>
  import("./CollabDrawer").then((m) => ({ default: m.CollabDrawer })),
);
const SpacesGitTab = lazy(() =>
  import("./spaces/SpacesGitTab").then((m) => ({ default: m.SpacesGitTab })),
);
const SpacesCloudTab = lazy(() =>
  import("./spaces/SpacesCloudTab").then((m) => ({ default: m.SpacesCloudTab })),
);

interface SpacesViewProps {
  space: SpaceSummary;
  currentUserId?: string;
  initialFilePath?: string | null;
  initialTab?: string | null;
  onInitialFileHandled?: () => void;
  onInitialTabHandled?: () => void;
  onStartAgentInSpace: (spaceSlug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

type VaultSubTab = "files" | "git" | "cloud";

interface UploadProgressState {
  fileName: string;
  part: number;
  totalParts: number;
  percent: number;
}

interface QueuedUploadItem extends ToneUploadFile {
  rawFile?: File;
}

const DEFAULT_PART_SIZE = 5 * 1024 * 1024;
const SHEET_PAGE_LIMIT = 50;

export function SpacesView({
  space,
  currentUserId,
  initialFilePath,
  initialTab,
  onInitialFileHandled,
  onInitialTabHandled,
  onStartAgentInSpace,
  onNavigateUri,
}: SpacesViewProps) {
  const { toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const versionsReqSeqRef = useRef(0);
  const versionsAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const td = useDataT();

  const normalizedInitialTab: VaultSubTab | null =
    initialTab === "git" || initialTab === "cloud" || initialTab === "files" ? initialTab : null;
  const [subTab, setSubTab] = useState<VaultSubTab>(normalizedInitialTab ?? "files");
  const [prevInitialTab, setPrevInitialTab] = useState<VaultSubTab | null>(normalizedInitialTab);
  if (normalizedInitialTab !== prevInitialTab) {
    setPrevInitialTab(normalizedInitialTab);
    if (normalizedInitialTab) {
      setSubTab(normalizedInitialTab);
    }
  }

  useEffect(() => {
    if (!normalizedInitialTab) return;
    onInitialTabHandled?.();
  }, [normalizedInitialTab, onInitialTabHandled]);
  const [gitCount, setGitCount] = useState<number>(0);
  const [cloudCount, setCloudCount] = useState<number>(0);

  const [cwd, setCwd] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [preview, setPreview] = useState<ActiveFilePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);

  // Drag-and-drop & ToneFileDropzone upload state
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<QueuedUploadItem[]>([]);
  const [lastFailedUpload, setLastFailedUpload] = useState<File[] | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isDesktopLg, setIsDesktopLg] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopLg(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Create folder / doc modal
  const [creatingMode, setCreatingMode] = useState<"folder" | "file" | null>(null);
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingItem, setCreatingItem] = useState(false);

  // Delete confirm
  const [pendingDelete, setPendingDelete] = useState<FileEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Rename / Move modal
  const [moveFromPath, setMoveFromPath] = useState<string | null>(null);
  const [moveToPath, setMoveToPath] = useState("");
  const [moving, setMoving] = useState(false);

  // Versions drawer
  const [versionsPath, setVersionsPath] = useState<string | null>(null);
  const [versionsList, setVersionsList] = useState<FileVersionItem[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);

  // Trash drawer
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashedFiles, setTrashedFiles] = useState<TrashedFileItem[]>([]);
  const [loadingTrash, setLoadingTrash] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [restoringTrashId, setRestoringTrashId] = useState<string | null>(null);

  // Universal fdb:// Collab Drawer & current user
  const [collabTarget, setCollabTarget] = useState<{ uri: string; title: string } | null>(null);
  const [autoEditPath, setAutoEditPath] = useState<string | null>(null);
  const [pendingNavAction, setPendingNavAction] = useState<(() => void) | null>(null);

  // Mount file to project dialog state
  const [mountFileTarget, setMountFileTarget] = useState<FileEntry | null>(null);
  const [spaceProjects, setSpaceProjects] = useState<ProjectItem[]>([]);
  const [loadingSpaceProjects, setLoadingSpaceProjects] = useState(false);
  const [mountProjectId, setMountProjectId] = useState("");
  const [mountRelation, setMountRelation] = useState("source");
  const [mountPinned, setMountPinned] = useState(false);
  const [mountNote, setMountNote] = useState("");
  const [mountingToProject, setMountingToProject] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);

  const openMountToProjectDialog = useCallback(
    (entry: FileEntry) => {
      setMountFileTarget(entry);
      setMountRelation("source");
      setMountPinned(false);
      setMountNote("");
      setMountError(null);
      setLoadingSpaceProjects(true);
      api
        .listProjects(space.slug)
        .then((list) => {
          const activeList = list.filter((p) => p.status !== "archived");
          const usable = activeList.length > 0 ? activeList : list;
          setSpaceProjects(usable);
          setMountProjectId(usable[0]?.id ?? "");
        })
        .catch((err: unknown) => {
          setMountError(err instanceof Error ? err.message : tRef.current("projects.loadFailed"));
          setSpaceProjects([]);
          setMountProjectId("");
        })
        .finally(() => {
          setLoadingSpaceProjects(false);
        });
    },
    [space.slug],
  );

  async function handleMountFileToProject() {
    if (!mountFileTarget || !mountProjectId || mountingToProject) return;
    setMountingToProject(true);
    setMountError(null);
    try {
      const targetUri = buildFileFdbUri(space.slug, mountFileTarget.rel_path);
      await api.addProjectLink(mountProjectId, {
        target_uri: targetUri,
        relation: mountRelation,
        pinned: mountPinned,
        note: mountNote.trim() || undefined,
      });
      const proj = spaceProjects.find((p) => p.id === mountProjectId);
      setMountFileTarget(null);
      toneToast.success(
        td("projects.ext.mountToProjectSuccess", { name: proj?.name ?? mountProjectId }),
      );
    } catch (err) {
      setMountError(err instanceof Error ? err.message : t("projects.linkRequiredError"));
    } finally {
      setMountingToProject(false);
    }
  }

  useEffect(() => {
    return () => {
      versionsAbortRef.current?.abort();
      previewAbortRef.current?.abort();
    };
  }, []);

  const directoryKey = `${space.slug}\0${cwd}`;
  const isDirectoryLoading = loadedKey !== directoryKey || refreshing;
  const visibleEntries = loadedKey === directoryKey ? entries : [];

  const subTabItems = useMemo<ReadonlyArray<ToneTabItem<VaultSubTab>>>(
    () => [
      { value: "files", label: t("vault.tab.files") },
      {
        value: "git",
        label: t("vault.tab.git"),
        badge: gitCount > 0 ? gitCount : undefined,
      },
      {
        value: "cloud",
        label: t("vault.tab.cloud"),
        badge: cloudCount > 0 ? cloudCount : undefined,
      },
    ],
    [cloudCount, gitCount, t],
  );

  const refreshCurrentDir = useCallback(() => {
    setError(null);
    setRefreshing(true);
    setRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${space.slug}\0${cwd}`;
    api
      .listSpaceFiles(space.slug, cwd, { signal: controller.signal })
      .then((res) => {
        if (!active) return;
        setEntries(res.items ?? []);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("vault.loadDirFailed"));
      })
      .finally(() => {
        if (!active) return;
        setLoadedKey(key);
        setRefreshing(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [space.slug, cwd, refreshTick]);

  const loadSheetPage = useCallback(
    async (entry: FileEntry, sheet?: string, offset = 0) => {
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      setLoadingPreview(true);
      setError(null);
      try {
        const data = await api.previewSheet(space.slug, entry.rel_path, {
          sheet,
          offset,
          limit: SHEET_PAGE_LIMIT,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setPreview({ kind: "sheet", entry, data, offset });
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : tRef.current("vault.sheetLoadFailed"));
        setPreview({ kind: "binary", entry });
      } finally {
        if (previewAbortRef.current === controller) {
          setLoadingPreview(false);
        }
      }
    },
    [space.slug],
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
    async (entry: FileEntry) => {
      if (entry.is_dir) {
        setCwd(entry.rel_path);
        setPreview(null);
        return;
      }
      setError(null);

      const kind = classifyFileKind(entry.rel_path, entry.mime_type);
      if (kind === "sheet") {
        await loadSheetPage(entry, undefined, 0);
        return;
      }
      if (
        kind === "image" ||
        kind === "pdf" ||
        kind === "audio" ||
        kind === "video" ||
        kind === "binary"
      ) {
        setPreview({ kind, entry });
        return;
      }

      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      setLoadingPreview(true);
      try {
        const fc = await api.readFile(space.slug, entry.rel_path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setPreview({ kind: "text", file: fc });
        setDraftContent(fc.content);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        setPreview({ kind: "binary", entry });
        setError(err instanceof Error ? err.message : tRef.current("vault.readFileFailed"));
      } finally {
        if (previewAbortRef.current === controller) {
          setLoadingPreview(false);
        }
      }
    },
    [loadSheetPage, space.slug],
  );

  const openEntry = useCallback(
    (entry: FileEntry) => {
      const currentRel =
        preview?.kind === "text" ? preview.file.rel_path : preview ? preview.entry.rel_path : null;
      if (!entry.is_dir && currentRel === entry.rel_path) return;
      guardDirtyNavigation(() => {
        setAutoEditPath(null);
        void openEntryDirect(entry);
      });
    },
    [guardDirtyNavigation, openEntryDirect, preview],
  );

  const openByRelPath = useCallback(
    async (rawRelPath: string, opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean }) => {
      const normalized = rawRelPath.replace(/^\/+/, "");
      if (!normalized) return;
      const runOpen = async () => {
        const slashIdx = normalized.lastIndexOf("/");
        const parentDir = slashIdx > 0 ? normalized.slice(0, slashIdx) : "";
        const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
        setCwd(parentDir);
        setAutoEditPath(opts?.enterEdit ? normalized : null);
        const syntheticEntry: FileEntry = {
          name: fileName,
          rel_path: normalized,
          is_dir: false,
          size_bytes: 0,
          mime_type: isSpreadsheetFile(normalized)
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : "",
          updated_at: "",
        };
        await openEntryDirect(syntheticEntry);
      };
      if (opts?.skipDirtyCheck) {
        await runOpen();
      } else {
        guardDirtyNavigation(() => {
          void runOpen();
        });
      }
    },
    [guardDirtyNavigation, openEntryDirect],
  );

  useEffect(() => {
    if (!initialFilePath) return;
    if (normalizedInitialTab === "git") {
      onInitialFileHandled?.();
      return;
    }
    const normalized = initialFilePath.replace(/^\/+/, "");
    if (!normalized) return;
    let active = true;
    const controller = new AbortController();
    const slashIdx = normalized.lastIndexOf("/");
    const parentDir = slashIdx > 0 ? normalized.slice(0, slashIdx) : "";
    const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
    const syntheticEntry: FileEntry = {
      name: fileName,
      rel_path: normalized,
      is_dir: false,
      size_bytes: 0,
      mime_type: isSpreadsheetFile(normalized)
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "",
      updated_at: "",
    };

    const loadInitial = async () => {
      const kind = classifyFileKind(normalized, syntheticEntry.mime_type);
      if (kind === "sheet") {
        try {
          const data = await api.previewSheet(space.slug, normalized, {
            offset: 0,
            limit: SHEET_PAGE_LIMIT,
            signal: controller.signal,
          });
          if (!active) return;
          setCwd(parentDir);
          setPreview({ kind: "sheet", entry: syntheticEntry, data, offset: 0 });
        } catch (err) {
          if (!active || isAbortError(err)) return;
          setCwd(parentDir);
          setPreview({ kind: "binary", entry: syntheticEntry });
          setError(err instanceof Error ? err.message : tRef.current("vault.sheetLoadFailed"));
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
        setCwd(parentDir);
        setPreview({ kind, entry: syntheticEntry });
      } else {
        try {
          const fc = await api.readFile(space.slug, normalized, { signal: controller.signal });
          if (!active) return;
          setCwd(parentDir);
          setPreview({ kind: "text", file: fc });
          setDraftContent(fc.content);
        } catch (err) {
          if (!active || isAbortError(err)) return;
          setCwd(parentDir);
          setPreview({ kind: "binary", entry: syntheticEntry });
          setError(err instanceof Error ? err.message : tRef.current("vault.readFileFailed"));
        }
      }
      if (active) onInitialFileHandled?.();
    };

    void loadInitial();
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialFilePath, normalizedInitialTab, onInitialFileHandled, space.slug]);

  async function handleFileSelect(files: FileList | File[] | null, retryIds?: Map<File, string>) {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    setLastFailedUpload(null);
    setError(null);

    const fileIdMap = new Map<File, string>();
    const newEntries: QueuedUploadItem[] = [];
    for (const file of list) {
      const existingId = retryIds?.get(file);
      const id = existingId ?? `${file.name}-${file.size}-${Date.now()}-${Math.random()}`;
      fileIdMap.set(file, id);
      if (!existingId) {
        newEntries.push({
          id,
          name: file.name,
          size: formatBytes(file.size),
          progress: 0,
          status: "queued",
          rawFile: file,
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
        const relPath = cwd ? `${cwd}/${file.name}` : file.name;
        setUploadQueue((prev) =>
          prev.map((q) =>
            q.id === itemId ? { ...q, status: "uploading", progress: 0, error: undefined } : q,
          ),
        );
        try {
          const initRes = await api.initUpload(space.slug, {
            path: relPath,
            size_bytes: file.size,
            mime_type: file.type || "application/octet-stream",
          });
          const partSize = initRes.part_size > 0 ? initRes.part_size : DEFAULT_PART_SIZE;
          const totalParts = Math.max(1, Math.ceil(file.size / partSize));

          for (let partIndex = 1; partIndex <= totalParts; partIndex += 1) {
            const start = (partIndex - 1) * partSize;
            const end = Math.min(file.size, start + partSize);
            const chunk = file.slice(start, end);
            const startPct = Math.min(99, Math.round(((partIndex - 1) / totalParts) * 100));
            setUploadProgress({
              fileName: file.name,
              part: partIndex,
              totalParts,
              percent: startPct,
            });
            setUploadQueue((prev) =>
              prev.map((q) => (q.id === itemId ? { ...q, progress: startPct } : q)),
            );
            await api.uploadPart(space.slug, initRes.upload_id, partIndex, chunk);
            const donePct = Math.round((partIndex / totalParts) * 100);
            setUploadProgress({
              fileName: file.name,
              part: partIndex,
              totalParts,
              percent: donePct,
            });
            setUploadQueue((prev) =>
              prev.map((q) => (q.id === itemId ? { ...q, progress: donePct } : q)),
            );
          }

          await api.completeUpload(space.slug, initRes.upload_id);
          setUploadQueue((prev) =>
            prev.map((q) => (q.id === itemId ? { ...q, progress: 100, status: "done" } : q)),
          );
          anySucceeded = true;
          toneToast.success(t("vault.uploadSuccess", { name: file.name }));
        } catch (err) {
          failedFiles.push(file);
          const msg = err instanceof Error ? err.message : String(err);
          setUploadQueue((prev) =>
            prev.map((q) => (q.id === itemId ? { ...q, status: "error", error: msg } : q)),
          );
          setError(t("vault.uploadFailed", { error: msg }));
        }
      }
      if (anySucceeded) {
        refreshCurrentDir();
      }
      if (failedFiles.length > 0) {
        setLastFailedUpload(failedFiles);
      }
    } finally {
      setUploadProgress(null);
    }
  }

  function handleRetryUploadItem(id: string) {
    const target = uploadQueue.find((item) => item.id === id);
    if (!target?.rawFile || uploadProgress) return;
    const retryMap = new Map<File, string>([[target.rawFile, id]]);
    void handleFileSelect([target.rawFile], retryMap);
  }

  function handleCopyFileUri(relPath: string) {
    const uri = buildFileFdbUri(space.slug, relPath);
    const fallbackCopy = (): boolean => {
      if (typeof document === "undefined") return false;
      const textarea = document.createElement("textarea");
      textarea.value = uri;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      document.body.appendChild(textarea);
      textarea.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      textarea.remove();
      return copied;
    };

    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(uri)
        .then(() => {
          toneToast.success(td("vault.ext.copiedUri"));
        })
        .catch(() => {
          if (fallbackCopy()) {
            toneToast.success(td("vault.ext.copiedUri"));
          } else {
            toneToast.error(t("vault.copyFailed"));
          }
        });
      return;
    }

    if (fallbackCopy()) {
      toneToast.success(td("vault.ext.copiedUri"));
    } else {
      toneToast.error(t("vault.copyFailed"));
    }
  }

  function handleDownloadFile(entry: FileEntry) {
    const a = document.createElement("a");
    a.href = api.getDownloadUrl(space.slug, entry.rel_path);
    a.download = entry.name;
    a.click();
  }

  async function handleCreateSubmit() {
    if (creatingItem || !creatingMode) return;
    const trimmed = newName.trim().replace(/^\/+/, "");
    if (!trimmed) {
      setCreateError(
        creatingMode === "folder" ? t("vault.folderRequired") : t("vault.docRequired"),
      );
      return;
    }
    const fullPath = cwd ? `${cwd}/${trimmed}` : trimmed;
    setCreatingItem(true);
    setCreateError(null);
    setError(null);
    try {
      let createdDocPath: string | null = null;
      if (creatingMode === "folder") {
        await api.createFolder(space.slug, fullPath);
        toneToast.success(t("vault.createdFolderToast", { name: trimmed }));
      } else {
        const fileName = fullPath.includes(".") ? fullPath : `${fullPath}.md`;
        await api.writeFile(space.slug, fileName, `# ${trimmed}\n\n`);
        createdDocPath = fileName;
        toneToast.success(
          t("vault.createdDocToast", { name: fileName.split("/").pop() ?? trimmed }),
        );
      }
      setNewName("");
      setCreateError(null);
      setCreatingMode(null);
      refreshCurrentDir();
      if (createdDocPath) {
        await openByRelPath(createdDocPath, { enterEdit: true, skipDirtyCheck: true });
      }
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t("vault.createFailed"));
    } finally {
      setCreatingItem(false);
    }
  }

  async function handleSaveFile() {
    if (!preview || preview.kind !== "text") return;
    const currentFile = preview.file;
    const contentToSave = draftContent;
    setSaving(true);
    setError(null);
    try {
      const savedEntry = await api.writeFile(space.slug, currentFile.rel_path, contentToSave);
      try {
        const refreshed = await api.readFile(space.slug, currentFile.rel_path);
        setPreview({ kind: "text", file: refreshed });
        setDraftContent(refreshed.content);
      } catch {
        // Save already persisted; update local preview so dirty state clears without false failure
        setPreview({
          kind: "text",
          file: {
            ...currentFile,
            content: contentToSave,
            size_bytes: savedEntry?.size_bytes ?? contentToSave.length,
          },
        });
      }
      refreshCurrentDir();
      toneToast.success(t("vault.savedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteEntry(space.slug, target.rel_path);
      const activeRelPath =
        preview?.kind === "text" ? preview.file.rel_path : preview ? preview.entry.rel_path : null;
      if (activeRelPath === target.rel_path) {
        setPreview(null);
      }
      setPendingDelete(null);
      refreshCurrentDir();
      toneToast.success(t("vault.deletedToast", { name: target.name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  }

  async function handleMoveFile() {
    if (!moveFromPath || moving) return;
    const target = moveToPath.trim().replace(/^\/+/, "");
    if (!target || target === moveFromPath) return;
    setMoving(true);
    setError(null);
    try {
      await apiData.moveFile(space.slug, { from_path: moveFromPath, to_path: target });
      setMoveFromPath(null);
      setMoveToPath("");
      toneToast.success(td("vault.ext.movedToast", { path: target }));
      refreshCurrentDir();
      await openByRelPath(target);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.saveFailed"));
    } finally {
      setMoving(false);
    }
  }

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
      const list = await apiData.listFileVersions(space.slug, relPath, {
        signal: controller.signal,
      });
      if (reqSeq !== versionsReqSeqRef.current) return;
      setVersionsList(list);
    } catch (err) {
      if (reqSeq !== versionsReqSeqRef.current || isAbortError(err)) return;
      setVersionsList([]);
      setVersionsError(err instanceof Error ? err.message : t("vault.readFileFailed"));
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
      await apiData.restoreFile(space.slug, { path: versionsPath, version_id: vid });
      toneToast.success(td("vault.ext.restoredToast"));
      setVersionsPath(null);
      await openByRelPath(versionsPath);
      refreshCurrentDir();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.saveFailed"));
    } finally {
      setRestoringVersionId(null);
    }
  }

  async function openTrashDrawer() {
    setTrashOpen(true);
    setTrashError(null);
    setLoadingTrash(true);
    try {
      const list = await apiData.listTrashedFiles(space.slug);
      setTrashedFiles(list);
    } catch (err) {
      setTrashedFiles([]);
      setTrashError(err instanceof Error ? err.message : t("vault.loadDirFailed"));
    } finally {
      setLoadingTrash(false);
    }
  }

  async function handleRestoreTrashedFile(item: TrashedFileItem) {
    if (restoringTrashId) return;
    setRestoringTrashId(item.id);
    setError(null);
    try {
      await apiData.restoreFile(space.slug, { file_id: item.id, path: item.rel_path });
      setTrashedFiles((prev) => prev.filter((f) => f.id !== item.id));
      toneToast.success(td("vault.ext.trashRestoredToast", { path: item.rel_path }));
      refreshCurrentDir();
      // Sync remaining trash list from server and refresh/load preview when safe
      void apiData
        .listTrashedFiles(space.slug)
        .then((list) => setTrashedFiles(list))
        .catch(() => {});
      const activeRelPath =
        preview?.kind === "text" ? preview.file.rel_path : preview ? preview.entry.rel_path : null;
      if (!hasDirtyTextDraft && (!activeRelPath || activeRelPath === item.rel_path)) {
        await openByRelPath(item.rel_path, { skipDirtyCheck: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.saveFailed"));
    } finally {
      setRestoringTrashId(null);
    }
  }

  async function handleReindexFile(relPath: string) {
    try {
      await apiData.reindexFile(space.slug, relPath);
      toneToast.success(td("vault.ext.reindexedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vault.searchFailed"));
    }
  }

  function handleAskAiAboutFile(relPath: string) {
    if (onNavigateUri) {
      const uri = buildFileFdbUri(space.slug, relPath);
      const prompt = td("vault.ext.askAiFilePrompt", { uri });
      onNavigateUri(
        `fdb://${encodeURIComponent(space.slug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
      );
      return;
    }
    onStartAgentInSpace(space.slug);
  }

  const breadcrumbItems = useMemo<ReadonlyArray<ToneBreadcrumbItem>>(() => {
    const segs = cwd ? cwd.split("/") : [];
    const items: ToneBreadcrumbItem[] = [
      {
        label: t("vault.root"),
        onClick: segs.length > 0 ? () => guardDirtyNavigation(() => setCwd("")) : undefined,
      },
    ];
    for (let idx = 0; idx < segs.length; idx += 1) {
      const seg = segs[idx];
      const target = segs.slice(0, idx + 1).join("/");
      const isLast = idx === segs.length - 1;
      items.push({
        label: seg,
        onClick: isLast ? undefined : () => guardDirtyNavigation(() => setCwd(target)),
      });
    }
    return items;
  }, [cwd, guardDirtyNavigation, t]);

  const activeRelPath =
    preview?.kind === "text" ? preview.file.rel_path : preview ? preview.entry.rel_path : null;
  const showListBottomBlur = visibleEntries.length > 8;

  const fileTreePane = (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragOver) setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        if (e.dataTransfer.files?.length) {
          void handleFileSelect(e.dataTransfer.files);
        }
      }}
      className={toneCn(
        "relative flex h-full min-h-[320px] flex-col transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
        isDragOver &&
          "bg-[var(--tone-bg-selected)]/35 ring-1 ring-inset ring-[var(--tone-primary)]",
      )}
    >
      {isDragOver && (
        <div className="pointer-events-none absolute inset-0 z-[var(--tone-z-sticky)] flex items-center justify-center bg-[var(--tone-bg-surface)]/85">
          <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            <Upload className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{td("vault.ext.dropHint")}</span>
          </div>
        </div>
      )}

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--tone-border)] px-4 py-2.5">
        <ToneBreadcrumb items={breadcrumbItems} locale={toneLocale} />
        {loadedKey === directoryKey && (
          <span className="font-sans tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {visibleEntries.length}
          </span>
        )}
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={toneCn(
            "tone-scrollbar min-h-0 flex-1 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto",
            !isDesktopLg && "max-h-[420px]",
            showListBottomBlur && "pb-8",
          )}
        >
          {isDirectoryLoading && visibleEntries.length === 0 ? (
            <div className="space-y-3 p-4">
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <ToneSkeleton className="h-4 w-4 shrink-0" />
                    <ToneSkeleton className={idx % 2 === 0 ? "h-4 w-3/5" : "h-4 w-2/5"} />
                  </div>
                  <ToneSkeleton className="h-3.5 w-12 shrink-0" />
                </div>
              ))}
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="p-5">
              <ToneEmptyState
                compact
                illustration="empty"
                title={t("vault.emptyDir")}
                description={td("vault.ext.dropHint")}
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      onClick={() => setUploadDialogOpen(true)}
                    >
                      {t("vault.uploadFile")}
                    </ToneButton>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setCreatingMode("file");
                        setNewName("");
                        setCreateError(null);
                      }}
                    >
                      {t("vault.newDoc")}
                    </ToneButton>
                  </div>
                }
              />
            </div>
          ) : (
            visibleEntries.map((entry) => {
              const isSelected = activeRelPath === entry.rel_path;
              const kind = entry.is_dir ? null : classifyFileKind(entry.name, entry.mime_type);
              const rowMenuItems: ToneDropdownMenuItem[] = [
                {
                  id: "open",
                  label: entry.is_dir ? t("vault.openFolder") : td("vault.ext.previewMode"),
                  icon: (
                    <ExternalLink
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => void openEntry(entry),
                },
                ...(!entry.is_dir
                  ? [
                      {
                        id: "download",
                        label: t("vault.download"),
                        icon: (
                          <Download
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => handleDownloadFile(entry),
                      },
                      {
                        id: "mount-project",
                        label: td("projects.ext.mountToProject"),
                        icon: (
                          <Briefcase
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => openMountToProjectDialog(entry),
                      },
                      {
                        id: "copy-uri",
                        label: td("vault.ext.copyUri"),
                        icon: (
                          <Link2
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => handleCopyFileUri(entry.rel_path),
                      },
                      {
                        id: "rename",
                        label: td("vault.ext.renameMove"),
                        icon: (
                          <FolderInput
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => {
                          setMoveFromPath(entry.rel_path);
                          setMoveToPath(entry.rel_path);
                        },
                      },
                    ]
                  : []),
                { type: "separator" },
                {
                  id: "delete",
                  label: t("common.delete"),
                  destructive: true,
                  icon: (
                    <Trash2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => setPendingDelete(entry),
                },
              ];

              return (
                <ToneContextMenu
                  key={entry.rel_path}
                  items={rowMenuItems}
                  mobileTitle={entry.name}
                  locale={toneLocale}
                >
                  <div
                    className={toneCn(
                      "group flex items-center justify-between gap-2 px-3.5 py-1.5 transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                      isSelected
                        ? "bg-[var(--tone-bg-selected)]"
                        : "hover:bg-[var(--tone-bg-hover)]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => void openEntry(entry)}
                      aria-current={isSelected ? "true" : undefined}
                      className="tone-focus flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[var(--tone-radius-sm)] py-1 text-left"
                    >
                      {entry.is_dir ? (
                        <Folder
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : kind === "sheet" ? (
                        <FileSpreadsheet
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : kind === "image" ? (
                        <FileImage
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : kind === "audio" ? (
                        <FileAudio
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : kind === "video" ? (
                        <FileVideo
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <FileText
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-muted)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      <span
                        className={toneCn(
                          "truncate text-[length:var(--tone-text-sm)]",
                          isSelected
                            ? "font-medium text-[var(--tone-ink)]"
                            : "font-normal text-[var(--tone-ink-secondary)]",
                        )}
                      >
                        {entry.name}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {entry.is_dir ? t("vault.dirLabel") : formatBytes(entry.size_bytes)}
                      </span>
                      {!entry.is_dir && (
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => openMountToProjectDialog(entry)}
                          aria-label={td("projects.ext.mountToProject")}
                          className="tone-hover-reveal tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                        >
                          <Briefcase
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      )}
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setPendingDelete(entry)}
                        aria-label={t("vault.deleteAria", { name: entry.name })}
                        className="tone-hover-reveal tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                      >
                        <Trash2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  </div>
                </ToneContextMenu>
              );
            })
          )}
        </div>
        {showListBottomBlur && <ToneProgressiveBlur edge="bottom" intensity="subtle" height={36} />}
      </div>
    </div>
  );

  const previewPane = (
    <SpacesFilePreview
      spaceSlug={space.slug}
      preview={preview}
      loading={loadingPreview}
      draftContent={draftContent}
      saving={saving}
      autoEditPath={autoEditPath}
      onChangeDraft={setDraftContent}
      onSaveTextFile={handleSaveFile}
      onLoadSheetPage={loadSheetPage}
      onOpenCollab={(uri, title) => setCollabTarget({ uri, title })}
      onOpenRenameMove={(relPath) => {
        setMoveFromPath(relPath);
        setMoveToPath(relPath);
      }}
      onOpenVersions={(relPath) => void openVersionsDrawer(relPath)}
      onReindexFile={(relPath) => void handleReindexFile(relPath)}
      onAskAiAboutFile={handleAskAiAboutFile}
      onNavigateUri={onNavigateUri}
    />
  );

  return (
    <div className="space-y-4">
      <TonePageHeader
        title={space.name || t("nav.vault")}
        bordered={false}
        actions={
          <>
            {subTab === "files" && (
              <>
                <ToneButton
                  variant={hasDirtyTextDraft ? "secondary" : "primary"}
                  size="sm"
                  disabled={Boolean(uploadProgress)}
                  loading={Boolean(uploadProgress)}
                  onClick={() => setUploadDialogOpen(true)}
                >
                  <Upload
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("vault.uploadFile")}
                </ToneButton>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setCreatingMode("folder");
                    setNewName("");
                    setCreateError(null);
                  }}
                >
                  <FolderPlus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("vault.newFolder")}
                </ToneButton>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setCreatingMode("file");
                    setNewName("");
                    setCreateError(null);
                  }}
                >
                  <FilePlus2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("vault.newDoc")}
                </ToneButton>
                <ToneButton variant="secondary" size="sm" onClick={() => void openTrashDrawer()}>
                  <Trash2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("vault.ext.trashBtn")}
                </ToneButton>
              </>
            )}

            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => onStartAgentInSpace(space.slug)}
            >
              <MessageSquarePlus
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("vault.askAssistant")}
            </ToneButton>

            {subTab === "files" && (
              <ToneTooltip content={t("vault.refreshDir")}>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  loading={isDirectoryLoading}
                  onClick={() => {
                    if (!isDirectoryLoading) refreshCurrentDir();
                  }}
                  aria-label={t("vault.refreshDir")}
                  className="tone-touch-target"
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </ToneTooltip>
            )}
          </>
        }
      />

      <div className="border-b border-[var(--tone-border)] pb-2">
        <ToneTabs
          aria-label={t("vault.tab.files")}
          size="sm"
          items={subTabItems}
          value={subTab}
          onChange={setSubTab}
          locale={toneLocale}
        />
      </div>

      {/* Upload Progress Strip */}
      {uploadProgress && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-3">
            <ToneProgressRing
              value={uploadProgress.percent}
              max={100}
              size="sm"
              tone="accent"
              label={uploadProgress.fileName}
              locale={toneLocale}
            />
            <span className="font-sans tone-tabular truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
              {t("vault.uploadingPart", {
                name: uploadProgress.fileName,
                part: uploadProgress.part,
                total: uploadProgress.totalParts,
                percent: uploadProgress.percent,
              })}
            </span>
          </div>
          <span className="font-sans tone-tabular shrink-0 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {uploadProgress.percent}%
          </span>
        </div>
      )}

      {/* Hybrid KB Search Bar (Files tab only) */}
      {subTab === "files" && (
        <SpacesSearchBar
          spaceSlug={space.slug}
          onOpenFileRelPath={(relPath) => {
            setSubTab("files");
            void openByRelPath(relPath);
          }}
          onNavigateUri={onNavigateUri}
        />
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => {
            setLastFailedUpload(null);
            setError(null);
          }}
          action={
            lastFailedUpload ? (
              <ToneButton
                variant="secondary"
                size="xs"
                loading={Boolean(uploadProgress)}
                onClick={() => void handleFileSelect(lastFailedUpload)}
              >
                {t("vault.retryUpload")}
              </ToneButton>
            ) : (
              <ToneButton variant="secondary" size="xs" onClick={refreshCurrentDir}>
                {t("common.refresh")}
              </ToneButton>
            )
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Tab Content */}
      {subTab === "git" ? (
        <Suspense
          fallback={
            <div className="py-6">
              <ToneSkeleton variant="text" lines={4} />
            </div>
          }
        >
          <SpacesGitTab
            spaceSlug={space.slug}
            onCountChange={setGitCount}
            onNavigateUri={onNavigateUri}
          />
        </Suspense>
      ) : subTab === "cloud" ? (
        <Suspense
          fallback={
            <div className="py-6">
              <ToneSkeleton variant="text" lines={4} />
            </div>
          }
        >
          <SpacesCloudTab
            spaceSlug={space.slug}
            isLocalOnlySpace={space.model_policy === "local_only"}
            onCountChange={setCloudCount}
            onOpenConflictFile={(relPath) => {
              setSubTab("files");
              void openByRelPath(relPath);
            }}
          />
        </Suspense>
      ) : isDesktopLg ? (
        /* Desktop Draggable Split Pane: File Tree & Inline Rich File Preview */
        <ToneSplitPane
          className="h-[calc(100dvh-13.5rem)] min-h-[420px]"
          defaultRatio={0.38}
          minFirstPx={240}
          minSecondPx={340}
          stackBelow={768}
          storageKey="fdbase-spaces-split"
          collapsible="first"
          firstLabel={t("vault.tab.files")}
          secondLabel={td("vault.ext.previewMode")}
          locale={toneLocale}
          firstClassName="overflow-hidden"
          secondClassName="p-4 sm:p-5"
          first={fileTreePane}
          second={previewPane}
        />
      ) : (
        /* Mobile / Narrow Stacked Layout (overflow=0px) */
        <div className="space-y-4">
          <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            {fileTreePane}
          </div>
          <div className="min-h-[340px] rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
            {previewPane}
          </div>
        </div>
      )}

      {/* Drag & Drop File Upload Dialog */}
      <ToneDialog
        open={uploadDialogOpen}
        onClose={() => {
          if (!uploadProgress) setUploadDialogOpen(false);
        }}
        closeDisabled={Boolean(uploadProgress)}
        title={t("vault.uploadFile")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={Boolean(uploadProgress)}
            onClick={() => setUploadDialogOpen(false)}
          >
            {t("common.close")}
          </ToneButton>
        }
      >
        <ToneFileDropzone
          files={uploadQueue}
          disabled={Boolean(uploadProgress)}
          onFilesSelected={(files) => void handleFileSelect(files)}
          onRemoveFile={(id) => setUploadQueue((prev) => prev.filter((item) => item.id !== id))}
          onRetryFile={handleRetryUploadItem}
          locale={toneLocale}
        />
      </ToneDialog>

      {/* Universal fdb:// Collab Drawer (Lazy) */}
      {collabTarget && (
        <Suspense fallback={null}>
          <CollabDrawer
            open={Boolean(collabTarget)}
            onClose={() => setCollabTarget(null)}
            spaceSlug={space.slug}
            targetUri={collabTarget.uri}
            targetTitle={collabTarget.title}
            currentUserId={currentUserId}
            onNavigateUri={onNavigateUri}
            onOpenUri={(uri) => {
              const canonicalMarker = `fdb://${space.slug}/vfs/file/`;
              const legacyMarker = `fdb://${space.slug}/file/`;
              const marker = uri.startsWith(canonicalMarker)
                ? canonicalMarker
                : uri.startsWith(legacyMarker)
                  ? legacyMarker
                  : null;
              if (marker) {
                const relPath = decodeURIComponent(uri.slice(marker.length));
                setCollabTarget(null);
                setSubTab("files");
                void openByRelPath(relPath);
              } else if (onNavigateUri) {
                setCollabTarget(null);
                onNavigateUri(uri);
              }
            }}
          />
        </Suspense>
      )}

      {/* Mount File to Project Dialog */}
      <ToneDialog
        open={mountFileTarget !== null}
        onClose={() => {
          if (!mountingToProject) setMountFileTarget(null);
        }}
        closeDisabled={mountingToProject}
        title={td("projects.ext.mountToProjectTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={mountingToProject}
              onClick={() => setMountFileTarget(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={mountingToProject}
              disabled={!mountProjectId || spaceProjects.length === 0}
              onClick={() => void handleMountFileToProject()}
            >
              {t("projects.linkAdd")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {mountError && <ToneAlert tone="destructive">{mountError}</ToneAlert>}
          {mountFileTarget && (
            <div className="truncate rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
              {mountFileTarget.rel_path}
            </div>
          )}
          {loadingSpaceProjects ? (
            <ToneSkeleton variant="text" lines={2} />
          ) : spaceProjects.length === 0 ? (
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {td("projects.ext.mountToProjectEmpty")}
            </p>
          ) : (
            <>
              <div className="space-y-1.5">
                <ToneLabel htmlFor="vault-mount-project">{t("nav.projects")}</ToneLabel>
                <ToneSelect
                  id="vault-mount-project"
                  value={mountProjectId}
                  onValueChange={setMountProjectId}
                  placeholder={td("projects.ext.mountToProjectSelect")}
                  aria-label={t("nav.projects")}
                  options={spaceProjects.map((p) => ({
                    value: p.id,
                    label: p.name,
                    description: p.slug,
                  }))}
                />
              </div>
              <div className="space-y-1.5">
                <ToneLabel htmlFor="vault-mount-relation">{t("collab.relationLabel")}</ToneLabel>
                <ToneSelect
                  id="vault-mount-relation"
                  value={mountRelation}
                  onValueChange={setMountRelation}
                  aria-label={t("collab.relationLabel")}
                  options={[
                    { value: "source", label: td("projects.ext.relation.source") },
                    { value: "deliverable", label: td("projects.ext.relation.deliverable") },
                    { value: "decision", label: td("projects.ext.relation.decision") },
                    { value: "reference", label: td("projects.ext.relation.reference") },
                    { value: "task", label: td("projects.ext.relation.task") },
                    { value: "stakeholder", label: td("projects.ext.relation.stakeholder") },
                  ]}
                />
              </div>
              <div className="space-y-1.5">
                <ToneLabel htmlFor="vault-mount-note" optionalLabel={t("common.optional")}>
                  {t("projects.linkNotePlaceholder")}
                </ToneLabel>
                <ToneInput
                  id="vault-mount-note"
                  size="sm"
                  value={mountNote}
                  onChange={(e) => setMountNote(e.target.value)}
                  placeholder={t("projects.linkNotePlaceholder")}
                />
              </div>
              <ToneSwitch
                checked={mountPinned}
                onCheckedChange={setMountPinned}
                label={t("projects.linkPinned")}
              />
            </>
          )}
        </div>
      </ToneDialog>

      {/* Rename / Move File Dialog */}
      <ToneDialog
        open={moveFromPath !== null}
        onClose={() => {
          if (!moving) setMoveFromPath(null);
        }}
        closeDisabled={moving}
        title={td("vault.ext.renameMoveTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={moving}
              onClick={() => setMoveFromPath(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={moving}
              disabled={!moveToPath.trim() || moveToPath.trim() === moveFromPath}
              onClick={() => void handleMoveFile()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="move-file-target" required>
            {td("vault.ext.targetPath")}
          </ToneLabel>
          <ToneInput
            id="move-file-target"
            value={moveToPath}
            onChange={(e) => setMoveToPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                e.preventDefault();
                void handleMoveFile();
              }
            }}
            className="font-mono"
          />
        </div>
      </ToneDialog>

      {/* File Versions Drawer */}
      <ToneSheet
        open={versionsPath !== null}
        onClose={() => setVersionsPath(null)}
        side="right"
        title={versionsPath ? `${td("vault.ext.versions")} · ${versionsPath}` : ""}
        locale={toneLocale}
      >
        {loadingVersions ? (
          <div className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : versionsError ? (
          <ToneAlert
            tone="destructive"
            action={
              versionsPath ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => void openVersionsDrawer(versionsPath)}
                >
                  {t("common.refresh")}
                </ToneButton>
              ) : undefined
            }
          >
            {versionsError}
          </ToneAlert>
        ) : versionsList.length === 0 ? (
          <ToneEmptyState compact illustration="empty" title={td("vault.ext.versionsEmpty")} />
        ) : (
          <ToneTimeline
            items={versionsList.map((ver, idx): ToneTimelineItem => {
              const vid = ver.id || `v-${idx}`;
              return {
                id: vid,
                title: `v${ver.version_no}`,
                time: ver.created_at
                  ? new Date(ver.created_at).toLocaleString(toneLocale === "zh" ? "zh-CN" : "en-US")
                  : "",
                detail: [
                  ver.note,
                  typeof ver.size_bytes === "number" ? formatBytes(ver.size_bytes) : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
                meta: (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={restoringVersionId === vid}
                    onClick={() => void handleRestoreVersion(ver)}
                  >
                    <RotateCcw
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("vault.ext.restoreVersion")}
                  </ToneButton>
                ),
              };
            })}
          />
        )}
      </ToneSheet>

      {/* Trash Drawer */}
      <ToneSheet
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        side="right"
        title={td("vault.ext.trashTitle")}
        locale={toneLocale}
      >
        {loadingTrash ? (
          <div className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : trashError ? (
          <ToneAlert
            tone="destructive"
            action={
              <ToneButton variant="secondary" size="xs" onClick={() => void openTrashDrawer()}>
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {trashError}
          </ToneAlert>
        ) : trashedFiles.length === 0 ? (
          <ToneEmptyState compact illustration="empty" title={td("vault.ext.trashEmpty")} />
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {trashedFiles.map((item) => (
              <div key={item.id} className="flex items-center justify-between gap-2 py-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="truncate font-mono text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                    {item.rel_path}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <span className="tone-tabular">{formatBytes(item.size_bytes)}</span>
                    {item.deleted_at && (
                      <span className="tone-tabular">
                        ·{" "}
                        {new Date(item.deleted_at).toLocaleString(
                          toneLocale === "zh" ? "zh-CN" : "en-US",
                        )}
                      </span>
                    )}
                  </div>
                </div>
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={restoringTrashId === item.id}
                  onClick={() => void handleRestoreTrashedFile(item)}
                >
                  <RotateCcw
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("vault.ext.restoreVersion")}
                </ToneButton>
              </div>
            ))}
          </div>
        )}
      </ToneSheet>

      {/* Create Folder / Document Dialog */}
      <ToneDialog
        open={creatingMode !== null}
        onClose={() => {
          if (!creatingItem) {
            setCreatingMode(null);
            setCreateError(null);
          }
        }}
        title={creatingMode === "folder" ? t("vault.newFolder") : t("vault.newDoc")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingItem}
              onClick={() => {
                setCreatingMode(null);
                setCreateError(null);
              }}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingItem}
              disabled={!newName.trim()}
              onClick={() => void handleCreateSubmit()}
            >
              {creatingMode === "folder" ? t("vault.createFolder") : t("vault.createDoc")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="new-entry-name" required>
            {creatingMode === "folder" ? t("vault.folderName") : t("vault.docName")}
          </ToneLabel>
          <ToneInput
            id="new-entry-name"
            value={newName}
            error={createError}
            onChange={(e) => {
              setNewName(e.target.value);
              if (createError) setCreateError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                e.preventDefault();
                void handleCreateSubmit();
              }
            }}
            placeholder={
              creatingMode === "folder" ? t("vault.folderPlaceholder") : t("vault.docPlaceholder")
            }
          />
        </div>
      </ToneDialog>

      {/* Delete Entry Confirmation */}
      <ToneConfirmDialog
        open={pendingDelete !== null}
        onClose={() => {
          if (!deleting) setPendingDelete(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
        title={pendingDelete?.is_dir ? t("vault.deleteFolderTitle") : t("vault.deleteFileTitle")}
        message={pendingDelete ? t("vault.deleteConfirm", { name: pendingDelete.name }) : undefined}
        confirmLabel={t("vault.confirmDelete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />

      {/* Unsaved File Draft Confirmation */}
      <ToneConfirmDialog
        open={pendingNavAction !== null}
        onClose={() => setPendingNavAction(null)}
        onConfirm={() => {
          const action = pendingNavAction;
          setPendingNavAction(null);
          action?.();
        }}
        title={td("vault.ext.unsavedFileTitle")}
        message={td("vault.ext.unsavedFileMessage")}
        confirmLabel={td("meetings.ext.discardAndSwitch")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </div>
  );
}
