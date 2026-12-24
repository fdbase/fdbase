import {
  ArrowLeft,
  FilePlus2,
  FolderPlus,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Upload,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneSelect } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiData, type FileVersionItem, type TrashedFileItem, useDataT } from "@/lib/api-data";
import {
  type GitTreeEntry,
  type KBQuota,
  type KBReindexRequest,
  type KBTreeEntry,
  apiKb,
} from "@/lib/api-kb";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { shellPluginRegistry, useShellCapabilities } from "@/shell/plugin-registry";
import type { AssetStoreItem, FileEntry, GitRepository, ProjectItem, SpaceSummary } from "@/types";
import { type TreeSortBy, getAncestorPaths, isDescendantOrSamePath } from "./spaces/kb-tree-utils";
import {
  buildFileFdbUri,
  classifyFileKind,
  formatBytes,
  isSpreadsheetFile,
} from "./spaces/space-utils";
import { type ActiveFilePreview, SpacesFilePreview } from "./spaces/SpacesFilePreview";
import { SpacesSearchBar } from "./spaces/SpacesSearchBar";
import { SpacesTree } from "./spaces/SpacesTree";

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

type RightPanelMode = "preview" | "git" | "cloud";

interface PersistedTreePrefs {
  expanded: string[];
  sortBy: TreeSortBy;
  compactFolders: boolean;
}

interface UploadProgressState {
  fileName: string;
  part: number;
  totalParts: number;
  percent: number;
}

interface QueuedUploadItem extends ToneUploadFile {
  rawFile?: File;
  targetDir?: string;
}

const DEFAULT_PART_SIZE = 5 * 1024 * 1024;
const SHEET_PAGE_LIMIT = 50;
const EMPTY_QUOTA: KBQuota = { used_bytes: 0, limit_bytes: 0, trash_count: 0 };

function storageKeyForSpace(slug: string): string {
  return `fdbase-kb-tree:${slug}`;
}

function loadTreePrefs(slug: string): PersistedTreePrefs {
  if (typeof window === "undefined") {
    return { expanded: [], sortBy: "name", compactFolders: false };
  }
  try {
    const raw = window.localStorage.getItem(storageKeyForSpace(slug));
    if (!raw) return { expanded: [], sortBy: "name", compactFolders: false };
    const parsed = JSON.parse(raw) as Partial<PersistedTreePrefs>;
    const sortBy: TreeSortBy =
      parsed.sortBy === "updated" || parsed.sortBy === "size" ? parsed.sortBy : "name";
    return {
      expanded: Array.isArray(parsed.expanded)
        ? parsed.expanded.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [],
      sortBy,
      compactFolders: Boolean(parsed.compactFolders),
    };
  } catch {
    return { expanded: [], sortBy: "name", compactFolders: false };
  }
}

function saveTreePrefs(slug: string, prefs: PersistedTreePrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKeyForSpace(slug), JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

function entryToFileEntry(entry: KBTreeEntry): FileEntry {
  return {
    name: entry.name,
    rel_path: entry.rel_path,
    is_dir: entry.is_dir || entry.kind === "folder",
    size_bytes: entry.size_bytes,
    mime_type: entry.mime_type,
    updated_at: entry.updated_at,
  };
}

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
  const isZh = toneLocale === "zh";
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const versionsReqSeqRef = useRef(0);
  const versionsAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const td = useDataT();
  const shellCaps = useShellCapabilities();
  const { refineryEnabled } = shellCaps;
  const gitEnabled = shellCaps.isExtensionEnabled("mod-git-kb", [
    "ext-git-kb",
    "ext-git",
    "git-kb",
    "gitkb",
  ]);
  const cloudEnabled = shellCaps.isExtensionEnabled("mod-cloud-assets", [
    "ext-cloud-assets",
    "cloud-assets",
    "cloudassets",
  ]);
  const projectsEnabled = shellCaps.isExtensionEnabled("mod-projects", [
    "ext-projects",
    "projects",
  ]);

  const normalizedInitialPanel: RightPanelMode | null =
    initialTab === "git"
      ? "git"
      : initialTab === "cloud"
        ? "cloud"
        : initialTab === "files"
          ? "preview"
          : null;
  const [rightPanel, setRightPanel] = useState<RightPanelMode>(normalizedInitialPanel ?? "preview");
  const [prevInitialPanel, setPrevInitialPanel] = useState<RightPanelMode | null>(
    normalizedInitialPanel,
  );
  if (normalizedInitialPanel !== prevInitialPanel) {
    setPrevInitialPanel(normalizedInitialPanel);
    if (normalizedInitialPanel) {
      setRightPanel(normalizedInitialPanel);
    }
  }

  useEffect(() => {
    if (!normalizedInitialPanel) return;
    onInitialTabHandled?.();
  }, [normalizedInitialPanel, onInitialTabHandled]);

  // Persistent per-space tree preferences
  const [prefsSlug, setPrefsSlug] = useState(space.slug);
  const initialPrefs = useMemo(() => loadTreePrefs(space.slug), [space.slug]);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set(initialPrefs.expanded),
  );
  const [sortBy, setSortBy] = useState<TreeSortBy>(initialPrefs.sortBy);
  const [compactFolders, setCompactFolders] = useState<boolean>(initialPrefs.compactFolders);

  if (prefsSlug !== space.slug) {
    setPrefsSlug(space.slug);
    const nextPrefs = loadTreePrefs(space.slug);
    setExpandedPaths(new Set(nextPrefs.expanded));
    setSortBy(nextPrefs.sortBy);
    setCompactFolders(nextPrefs.compactFolders);
  }

  useEffect(() => {
    saveTreePrefs(space.slug, {
      expanded: Array.from(expandedPaths),
      sortBy,
      compactFolders,
    });
  }, [compactFolders, expandedPaths, sortBy, space.slug]);

  // Tree normalized store
  const [childrenByParent, setChildrenByParent] = useState<Record<string, KBTreeEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [pinnedEntries, setPinnedEntries] = useState<KBTreeEntry[]>([]);
  const [quota, setQuota] = useState<KBQuota>(EMPTY_QUOTA);
  const [loadedSpaceSlug, setLoadedSpaceSlug] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Multi-source: Git & Cloud state (lazy-loaded only when expanded or tab active)
  const [gitRepos, setGitRepos] = useState<GitRepository[]>([]);
  const [gitTreeByKey, setGitTreeByKey] = useState<Record<string, GitTreeEntry[]>>({});
  const [loadingGitKeys, setLoadingGitKeys] = useState<Set<string>>(() => new Set());
  const [cloudStores, setCloudStores] = useState<AssetStoreItem[]>([]);
  const [sourcesTick, setSourcesTick] = useState(0);
  const [gitSourcesRequested, setGitSourcesRequested] = useState(
    () => normalizedInitialPanel === "git",
  );
  const [cloudSourcesRequested, setCloudSourcesRequested] = useState(
    () => normalizedInitialPanel === "cloud",
  );

  // Preview state
  const [preview, setPreview] = useState<ActiveFilePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);

  // Upload state
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [uploadTargetDir, setUploadTargetDir] = useState("");
  const [uploadQueue, setUploadQueue] = useState<QueuedUploadItem[]>([]);
  const [lastFailedUpload, setLastFailedUpload] = useState<{
    files: File[];
    targetDir: string;
  } | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState | null>(null);
  const [isDesktopMd, setIsDesktopMd] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );
  const [mobilePane, setMobilePane] = useState<"tree" | "detail">(() =>
    initialFilePath || normalizedInitialPanel ? "detail" : "tree",
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopMd(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Create folder / doc modal
  const [creatingMode, setCreatingMode] = useState<"folder" | "file" | null>(null);
  const [createTargetDir, setCreateTargetDir] = useState("");
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingItem, setCreatingItem] = useState(false);

  // Delete confirm
  const [pendingDelete, setPendingDelete] = useState<KBTreeEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Rename / Move modal (supports single rename/move OR batch move to target dir)
  const [moveSourcePaths, setMoveSourcePaths] = useState<string[] | null>(null);
  const [moveTargetInput, setMoveTargetInput] = useState("");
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

  // Dirty nav guard (CollabDrawer is hosted globally via ShellResourceDrawerHost)
  const [autoEditPath, setAutoEditPath] = useState<string | null>(null);
  const [pendingNavAction, setPendingNavAction] = useState<(() => void) | null>(null);

  // Mount file to project dialog state
  const [mountFileTarget, setMountFileTarget] = useState<KBTreeEntry | null>(null);
  const [spaceProjects, setSpaceProjects] = useState<ProjectItem[]>([]);
  const [loadingSpaceProjects, setLoadingSpaceProjects] = useState(false);
  const [mountProjectId, setMountProjectId] = useState("");
  const [mountRelation, setMountRelation] = useState("source");
  const [mountPinned, setMountPinned] = useState(false);
  const [mountNote, setMountNote] = useState("");
  const [mountingToProject, setMountingToProject] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);

  const loadedSpaceSlugRef = useRef<string | null>(null);
  const expandedRef = useRef(expandedPaths);
  useEffect(() => {
    expandedRef.current = expandedPaths;
  }, [expandedPaths]);

  useEffect(() => {
    return () => {
      versionsAbortRef.current?.abort();
      previewAbortRef.current?.abort();
    };
  }, []);

  const refreshTree = useCallback(() => {
    setError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  // Load root + all currently expanded folders (1 batch request when backend supports /tree/batch)
  // Uses loadedSpaceSlugRef (not state dependency) so setting loadedSpaceSlug never triggers a second fetch.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const pathsToLoad = ["", ...Array.from(expandedRef.current)];

    const loadAll = async () => {
      try {
        if (pathsToLoad.length > 1) {
          try {
            const batch = await apiKb.getTreeBatch(space.slug, pathsToLoad, {
              signal: controller.signal,
            });
            if (!active) return;
            setChildrenByParent((prev) => ({
              ...(loadedSpaceSlugRef.current === space.slug ? prev : {}),
              ...batch.children_by_path,
            }));
            setPinnedEntries(batch.pinned);
            setQuota(batch.quota);
            setError(null);
            loadedSpaceSlugRef.current = space.slug;
            setLoadedSpaceSlug(space.slug);
            return;
          } catch (batchErr) {
            if (!active || isAbortError(batchErr)) return;
            // Fallback to individual getTreeWithFallback calls
          }
        }

        const rootRes = await apiKb.getTreeWithFallback(space.slug, "", {
          signal: controller.signal,
        });
        if (!active) return;

        const nextMap: Record<string, KBTreeEntry[]> = { "": rootRes.entries };
        const extraDirs = pathsToLoad.filter((p) => p !== "");
        if (extraDirs.length > 0) {
          const results = await Promise.allSettled(
            extraDirs.map((dir) =>
              apiKb.getTreeWithFallback(space.slug, dir, { signal: controller.signal }),
            ),
          );
          if (!active) return;
          results.forEach((res, idx) => {
            if (res.status === "fulfilled") {
              nextMap[extraDirs[idx]] = res.value.entries;
            }
          });
        }
        setChildrenByParent(nextMap);
        setPinnedEntries(rootRes.pinned);
        setQuota(rootRes.quota);
        setError(null);
        loadedSpaceSlugRef.current = space.slug;
        setLoadedSpaceSlug(space.slug);
      } catch (err) {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
        loadedSpaceSlugRef.current = space.slug;
        setLoadedSpaceSlug(space.slug);
      }
    };

    void loadAll();
    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshTick, space.slug]);

  // Lazy-load Git repositories only when mod-git-kb is active and Git panel/section is opened
  useEffect(() => {
    if (!gitEnabled || (!gitSourcesRequested && rightPanel !== "git")) return;
    let active = true;
    void api
      .listGitRepositories(space.slug)
      .then((list) => {
        if (active) setGitRepos(list ?? []);
      })
      .catch(() => {
        if (active) setGitRepos([]);
      });
    return () => {
      active = false;
    };
  }, [gitEnabled, gitSourcesRequested, rightPanel, space.slug, sourcesTick, refreshTick]);

  // Lazy-load Cloud stores only when mod-cloud-assets is active and Cloud panel/section is opened
  useEffect(() => {
    if (!cloudEnabled || (!cloudSourcesRequested && rightPanel !== "cloud")) return;
    let active = true;
    void api
      .listAssetStores(space.slug)
      .then((list) => {
        if (active) setCloudStores(list ?? []);
      })
      .catch(() => {
        if (active) setCloudStores([]);
      });
    return () => {
      active = false;
    };
  }, [cloudEnabled, cloudSourcesRequested, rightPanel, space.slug, sourcesTick, refreshTick]);

  const loadDirectoryChildren = useCallback(
    async (dirPath: string) => {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const res = await apiKb.getTreeWithFallback(space.slug, dirPath);
        setChildrenByParent((prev) => ({ ...prev, [dirPath]: res.entries }));
        if (res.pinned.length > 0) setPinnedEntries(res.pinned);
        if (res.quota.limit_bytes > 0 || res.quota.used_bytes > 0 || res.quota.trash_count > 0) {
          setQuota(res.quota);
        }
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    },
    [space.slug],
  );

  const handleExpandDir = useCallback(
    (relPath: string) => {
      setExpandedPaths((prev) => {
        if (prev.has(relPath)) return prev;
        const next = new Set(prev);
        next.add(relPath);
        return next;
      });
      if (!childrenByParent[relPath]) {
        void loadDirectoryChildren(relPath);
      }
    },
    [childrenByParent, loadDirectoryChildren],
  );

  const handleToggleDir = useCallback(
    (relPath: string) => {
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(relPath)) {
          next.delete(relPath);
        } else {
          next.add(relPath);
          if (!childrenByParent[relPath]) {
            void loadDirectoryChildren(relPath);
          }
        }
        return next;
      });
    },
    [childrenByParent, loadDirectoryChildren],
  );

  const revealPath = useCallback(
    async (relPath: string) => {
      const clean = relPath.replace(/^\/+|\/+$/g, "");
      if (!clean) return;
      const ancestors = getAncestorPaths(clean);
      const dirsToExpand = [...ancestors];
      // If revealing a directory directly, include itself too
      if (
        childrenByParent[clean] !== undefined ||
        Object.values(childrenByParent).some((list) =>
          list.some((item) => item.rel_path === clean && (item.is_dir || item.kind === "folder")),
        )
      ) {
        dirsToExpand.push(clean);
      }
      if (dirsToExpand.length === 0) return;
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        for (const d of dirsToExpand) next.add(d);
        return next;
      });
      const missing = dirsToExpand.filter((d) => !childrenByParent[d]);
      if (missing.length > 0) {
        await Promise.allSettled(missing.map((d) => loadDirectoryChildren(d)));
      }
    },
    [childrenByParent, loadDirectoryChildren],
  );

  const openMountToProjectDialog = useCallback(
    (entry: KBTreeEntry) => {
      if (!projectsEnabled) return;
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
          setMountError(formatHumanError(err, tRef.current, "projects.loadFailed").message);
          setSpaceProjects([]);
          setMountProjectId("");
        })
        .finally(() => {
          setLoadingSpaceProjects(false);
        });
    },
    [projectsEnabled, space.slug],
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
      setMountError(formatHumanError(err, t, "projects.linkRequiredError").message);
    } finally {
      setMountingToProject(false);
    }
  }

  const loadSheetPage = useCallback(
    async (
      entry: FileEntry,
      sheet?: string,
      offset = 0,
      sha256?: string,
      refineryStatus?: string,
    ) => {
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
        setPreview({ kind: "sheet", entry, data, offset, sha256, refineryStatus });
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        setError(formatHumanError(err, tRef.current, "vault.sheetLoadFailed").message);
        setPreview({ kind: "binary", entry, sha256, refineryStatus });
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
    async (entry: KBTreeEntry) => {
      if (entry.is_dir || entry.kind === "folder") {
        handleToggleDir(entry.rel_path);
        return;
      }
      setRightPanel("preview");
      setMobilePane("detail");
      setError(null);
      const fileEntry = entryToFileEntry(entry);
      const kind = classifyFileKind(entry.rel_path, entry.mime_type);
      const nextRefineryStatus = refineryEnabled ? entry.refinery_status : undefined;
      if (kind === "sheet") {
        await loadSheetPage(fileEntry, undefined, 0, entry.sha256, nextRefineryStatus);
        return;
      }
      if (
        kind === "image" ||
        kind === "pdf" ||
        kind === "audio" ||
        kind === "video" ||
        kind === "binary"
      ) {
        setPreview({
          kind,
          entry: fileEntry,
          sha256: entry.sha256,
          refineryStatus: nextRefineryStatus,
        });
        return;
      }

      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      setLoadingPreview(true);
      try {
        const fc = await api.readFile(space.slug, entry.rel_path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setPreview({
          kind: "text",
          file: fc,
          sha256: entry.sha256,
          refineryStatus: nextRefineryStatus,
        });
        setDraftContent(fc.content);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        setPreview({
          kind: "binary",
          entry: fileEntry,
          sha256: entry.sha256,
          refineryStatus: nextRefineryStatus,
        });
        setError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
      } finally {
        if (previewAbortRef.current === controller) {
          setLoadingPreview(false);
        }
      }
    },
    [handleToggleDir, loadSheetPage, refineryEnabled, space.slug],
  );

  const openEntry = useCallback(
    (entry: KBTreeEntry) => {
      const currentRel =
        preview?.kind === "text"
          ? preview.file.rel_path
          : preview && preview.kind !== "git-blob"
            ? preview.entry.rel_path
            : null;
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
    async (rawRelPath: string, opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean }) => {
      const normalized = rawRelPath.replace(/^\/+/, "");
      if (!normalized) return;
      const runOpen = async () => {
        const slashIdx = normalized.lastIndexOf("/");
        const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
        setRightPanel("preview");
        setAutoEditPath(opts?.enterEdit ? normalized : null);
        void revealPath(normalized);
        // Find cached metadata if available
        const parentDir = slashIdx > 0 ? normalized.slice(0, slashIdx) : "";
        const cached = childrenByParent[parentDir]?.find((item) => item.rel_path === normalized);
        const synthetic: KBTreeEntry = cached ?? {
          name: fileName,
          rel_path: normalized,
          kind: "file",
          is_dir: false,
          size_bytes: 0,
          mime_type: isSpreadsheetFile(normalized)
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : "",
          updated_at: "",
        };
        await openEntryDirect(synthetic);
      };
      if (opts?.skipDirtyCheck) {
        await runOpen();
      } else {
        guardDirtyNavigation(() => {
          void runOpen();
        });
      }
    },
    [childrenByParent, guardDirtyNavigation, openEntryDirect, revealPath],
  );

  // Initial deep-linked file opening
  useEffect(() => {
    if (!initialFilePath) return;
    if (normalizedInitialPanel === "git") {
      onInitialFileHandled?.();
      return;
    }
    const normalized = initialFilePath.replace(/^\/+/, "");
    if (!normalized) return;
    let active = true;
    const controller = new AbortController();
    const slashIdx = normalized.lastIndexOf("/");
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
      setRightPanel("preview");
      setMobilePane("detail");
      void revealPath(normalized);
      const kind = classifyFileKind(normalized, syntheticEntry.mime_type);
      if (kind === "sheet") {
        try {
          const data = await api.previewSheet(space.slug, normalized, {
            offset: 0,
            limit: SHEET_PAGE_LIMIT,
            signal: controller.signal,
          });
          if (!active) return;
          setPreview({ kind: "sheet", entry: syntheticEntry, data, offset: 0 });
        } catch (err) {
          if (!active || isAbortError(err)) return;
          setPreview({ kind: "binary", entry: syntheticEntry });
          setError(formatHumanError(err, tRef.current, "vault.sheetLoadFailed").message);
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
          const fc = await api.readFile(space.slug, normalized, { signal: controller.signal });
          if (!active) return;
          setPreview({ kind: "text", file: fc });
          setDraftContent(fc.content);
        } catch (err) {
          if (!active || isAbortError(err)) return;
          setPreview({ kind: "binary", entry: syntheticEntry });
          setError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
        }
      }
      if (active) onInitialFileHandled?.();
    };

    void loadInitial();
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialFilePath, normalizedInitialPanel, onInitialFileHandled, revealPath, space.slug]);

  // Git tree lazy loading & blob preview
  const handleToggleGitFolder = useCallback(
    async (repo: GitRepository, dirPath: string) => {
      const key = `${repo.id}:${dirPath}`;
      if (gitTreeByKey[key] || loadingGitKeys.has(key)) return;
      setLoadingGitKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        const res = await apiKb.getGitTree(repo.id, {
          ref: repo.default_ref || undefined,
          path: dirPath || undefined,
        });
        setGitTreeByKey((prev) => ({ ...prev, [key]: res.entries }));
      } catch (err) {
        toneToast.error(formatHumanError(err, tRef.current, "vault.loadDirFailed").message);
      } finally {
        setLoadingGitKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [gitTreeByKey, loadingGitKeys],
  );

  const handleOpenGitBlob = useCallback(
    (repo: GitRepository, filePath: string) => {
      guardDirtyNavigation(() => {
        setRightPanel("preview");
        setMobilePane("detail");
        previewAbortRef.current?.abort();
        const controller = new AbortController();
        previewAbortRef.current = controller;
        setLoadingPreview(true);
        setError(null);
        apiData
          .readGitBlob(repo.id, filePath, repo.default_ref || undefined)
          .then((blob) => {
            if (controller.signal.aborted) return;
            setPreview({ kind: "git-blob", repo, blob });
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) return;
            setError(formatHumanError(err, tRef.current, "vault.readFileFailed").message);
          })
          .finally(() => {
            if (previewAbortRef.current === controller) {
              setLoadingPreview(false);
            }
          });
      });
    },
    [guardDirtyNavigation],
  );

  // Chunked 5MB upload (supports targetDir for drag-to-folder upload!)
  async function handleFileSelect(
    files: FileList | File[] | null,
    retryIds?: Map<File, string>,
    targetDirOverride?: string,
  ) {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    const destDir = (targetDirOverride ?? uploadTargetDir).replace(/^\/+|\/+$/g, "");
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
          const msg = formatHumanError(err, t, "humanError.unknown").message;
          setUploadQueue((prev) =>
            prev.map((q) => (q.id === itemId ? { ...q, status: "error", error: msg } : q)),
          );
          setError(t("vault.uploadFailed", { error: msg }));
        }
      }
      if (anySucceeded) {
        if (destDir) handleExpandDir(destDir);
        refreshTree();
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
          if (fallbackCopy()) toneToast.success(td("vault.ext.copiedUri"));
          else toneToast.error(t("vault.copyFailed"));
        });
      return;
    }

    if (fallbackCopy()) toneToast.success(td("vault.ext.copiedUri"));
    else toneToast.error(t("vault.copyFailed"));
  }

  function handleDownloadFile(entry: KBTreeEntry) {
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
    const baseDir = createTargetDir.replace(/^\/+|\/+$/g, "");
    const fullPath = baseDir ? `${baseDir}/${trimmed}` : trimmed;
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
      if (baseDir) handleExpandDir(baseDir);
      refreshTree();
      if (createdDocPath) {
        await openByRelPath(createdDocPath, { enterEdit: true, skipDirtyCheck: true });
      }
    } catch (err) {
      setCreateError(formatHumanError(err, t, "vault.createFailed").message);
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
        setPreview({
          kind: "text",
          file: refreshed,
          sha256: preview.sha256,
          refineryStatus: refineryEnabled ? preview.refineryStatus : undefined,
        });
        setDraftContent(refreshed.content);
      } catch {
        setPreview({
          kind: "text",
          file: {
            ...currentFile,
            content: contentToSave,
            size_bytes: savedEntry?.size_bytes ?? contentToSave.length,
          },
          sha256: preview.sha256,
          refineryStatus: refineryEnabled ? preview.refineryStatus : undefined,
        });
      }
      refreshTree();
      toneToast.success(t("vault.savedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "vault.saveFailed").message);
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
        preview?.kind === "text"
          ? preview.file.rel_path
          : preview && preview.kind !== "git-blob"
            ? preview.entry.rel_path
            : null;
      if (activeRelPath === target.rel_path) {
        setPreview(null);
      }
      setPendingDelete(null);
      refreshTree();
      toneToast.success(t("vault.deletedToast", { name: target.name }));
    } catch (err) {
      setError(formatHumanError(err, t, "vault.deleteFailed").message);
    } finally {
      setDeleting(false);
    }
  }

  const handleRenameEntry = useCallback(
    async (fromPath: string, nextName: string): Promise<boolean> => {
      const slash = fromPath.lastIndexOf("/");
      const parentDir = slash > 0 ? fromPath.slice(0, slash) : "";
      const toPath = parentDir ? `${parentDir}/${nextName}` : nextName;
      if (toPath === fromPath) return true;
      setError(null);
      try {
        try {
          await apiKb.moveEntry(space.slug, { from_path: fromPath, to_path: toPath });
        } catch {
          await apiData.moveFile(space.slug, { from_path: fromPath, to_path: toPath });
        }
        toneToast.success(td("vault.ext.movedToast", { path: toPath }));
        refreshTree();
        const activeRel =
          preview?.kind === "text"
            ? preview.file.rel_path
            : preview && preview.kind !== "git-blob"
              ? preview.entry.rel_path
              : null;
        if (activeRel === fromPath) {
          void openByRelPath(toPath, { skipDirtyCheck: true });
        }
        return true;
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
        return false;
      }
    },
    [openByRelPath, preview, refreshTree, space.slug, td],
  );

  const handleMoveEntries = useCallback(
    async (paths: string[], targetDir: string) => {
      const cleanDir = targetDir.replace(/^\/+|\/+$/g, "");
      const validPaths = paths.filter((p) => !isDescendantOrSamePath(p, cleanDir));
      if (validPaths.length === 0) return;
      setError(null);
      try {
        if (validPaths.length === 1) {
          const src = validPaths[0];
          const baseName = src.split("/").pop() ?? src;
          const destPath = cleanDir ? `${cleanDir}/${baseName}` : baseName;
          if (destPath === src) return;
          try {
            await apiKb.moveEntry(space.slug, { from_path: src, to_path: destPath });
          } catch {
            await apiData.moveFile(space.slug, { from_path: src, to_path: destPath });
          }
          toneToast.success(td("vault.ext.movedToast", { path: destPath }));
        } else {
          try {
            const res = await apiKb.batchEntries(space.slug, {
              action: "move",
              paths: validPaths,
              target_dir: cleanDir,
            });
            toneToast.success(
              isZh ? `已移动 ${res.succeeded.length} 项` : `Moved ${res.succeeded.length} items`,
            );
          } catch {
            // Sequential fallback on older backend
            for (const src of validPaths) {
              const baseName = src.split("/").pop() ?? src;
              const destPath = cleanDir ? `${cleanDir}/${baseName}` : baseName;
              if (destPath !== src) {
                await apiData.moveFile(space.slug, { from_path: src, to_path: destPath });
              }
            }
            toneToast.success(
              isZh ? `已移动 ${validPaths.length} 项` : `Moved ${validPaths.length} items`,
            );
          }
        }
        if (cleanDir) handleExpandDir(cleanDir);
        refreshTree();
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "vault.saveFailed").message);
      }
    },
    [handleExpandDir, isZh, refreshTree, space.slug, td],
  );

  async function handleMoveDialogSubmit() {
    if (!moveSourcePaths || moveSourcePaths.length === 0 || moving) return;
    const rawTarget = moveTargetInput.trim().replace(/^\/+/, "");
    setMoving(true);
    setError(null);
    try {
      if (moveSourcePaths.length === 1) {
        const fromPath = moveSourcePaths[0];
        if (!rawTarget || rawTarget === fromPath) return;
        try {
          await apiKb.moveEntry(space.slug, { from_path: fromPath, to_path: rawTarget });
        } catch {
          await apiData.moveFile(space.slug, { from_path: fromPath, to_path: rawTarget });
        }
        setMoveSourcePaths(null);
        setMoveTargetInput("");
        toneToast.success(td("vault.ext.movedToast", { path: rawTarget }));
        refreshTree();
        const activeRel =
          preview?.kind === "text"
            ? preview.file.rel_path
            : preview && preview.kind !== "git-blob"
              ? preview.entry.rel_path
              : null;
        if (activeRel === fromPath) {
          await openByRelPath(rawTarget, { skipDirtyCheck: true });
        }
      } else {
        await handleMoveEntries(moveSourcePaths, rawTarget);
        setMoveSourcePaths(null);
        setMoveTargetInput("");
      }
    } catch (err) {
      setError(formatHumanError(err, t, "vault.saveFailed").message);
    } finally {
      setMoving(false);
    }
  }

  const handleTogglePin = useCallback(
    async (entry: KBTreeEntry) => {
      const nextPinned = !entry.pinned;
      try {
        await apiKb.pinEntry(space.slug, {
          path: entry.rel_path,
          kind: entry.is_dir || entry.kind === "folder" ? "folder" : "file",
          pinned: nextPinned,
        });
        toneToast.success(
          nextPinned
            ? isZh
              ? `已置顶 ${entry.name}`
              : `Pinned ${entry.name}`
            : isZh
              ? `已取消置顶 ${entry.name}`
              : `Unpinned ${entry.name}`,
        );
        refreshTree();
      } catch (err) {
        toneToast.error(formatHumanError(err, tRef.current, "vault.saveFailed").message);
      }
    },
    [isZh, refreshTree, space.slug],
  );

  const handleBatchReindex = useCallback(
    async (paths: string[]) => {
      if (!refineryEnabled || paths.length === 0) return;
      try {
        try {
          const res = await apiKb.batchEntries(space.slug, { action: "reindex", paths });
          toneToast.success(
            isZh
              ? `已提交 ${res.succeeded.length} 项重新解析`
              : `Queued reindex for ${res.succeeded.length} items`,
          );
        } catch {
          for (const p of paths) {
            await apiData.reindexFile(space.slug, p);
          }
          toneToast.success(td("vault.ext.reindexedToast"));
        }
        refreshTree();
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "vault.searchFailed").message);
      }
    },
    [isZh, refineryEnabled, refreshTree, space.slug, td],
  );

  const handleBatchTrash = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      try {
        try {
          const res = await apiKb.batchEntries(space.slug, { action: "trash", paths });
          toneToast.success(
            isZh
              ? `已移入回收站 ${res.succeeded.length} 项`
              : `Moved ${res.succeeded.length} items to Trash`,
          );
        } catch {
          for (const p of paths) {
            await api.deleteEntry(space.slug, p);
          }
          toneToast.success(
            isZh ? `已移入回收站 ${paths.length} 项` : `Moved ${paths.length} items to Trash`,
          );
        }
        const activeRel =
          preview?.kind === "text"
            ? preview.file.rel_path
            : preview && preview.kind !== "git-blob"
              ? preview.entry.rel_path
              : null;
        if (activeRel && paths.includes(activeRel)) {
          setPreview(null);
        }
        refreshTree();
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "vault.deleteFailed").message);
      }
    },
    [isZh, preview, refreshTree, space.slug],
  );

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
      setVersionsError(formatHumanError(err, t, "vault.readFileFailed").message);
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
      refreshTree();
    } catch (err) {
      setError(formatHumanError(err, t, "vault.saveFailed").message);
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
      setTrashError(formatHumanError(err, t, "vault.loadDirFailed").message);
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
      refreshTree();
      void apiData
        .listTrashedFiles(space.slug)
        .then((list) => setTrashedFiles(list))
        .catch(() => {});
      const activeRelPath =
        preview?.kind === "text"
          ? preview.file.rel_path
          : preview && preview.kind !== "git-blob"
            ? preview.entry.rel_path
            : null;
      if (!hasDirtyTextDraft && (!activeRelPath || activeRelPath === item.rel_path)) {
        await openByRelPath(item.rel_path, { skipDirtyCheck: true });
      }
    } catch (err) {
      setError(formatHumanError(err, t, "vault.saveFailed").message);
    } finally {
      setRestoringTrashId(null);
    }
  }

  async function handleReindexFile(relPath: string, tier?: KBReindexRequest["tier"]) {
    if (!refineryEnabled) return;
    try {
      if (tier) {
        // Already submitted by SpacesFilePreview; just refresh tree status
        refreshTree();
        return;
      }
      await apiData.reindexFile(space.slug, relPath);
      toneToast.success(td("vault.ext.reindexedToast"));
      refreshTree();
    } catch (err) {
      setError(formatHumanError(err, t, "vault.searchFailed").message);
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

  const activeFilePath =
    preview?.kind === "text"
      ? preview.file.rel_path
      : preview && preview.kind !== "git-blob"
        ? preview.entry.rel_path
        : null;
  const activeGitKey =
    preview?.kind === "git-blob" ? `${preview.repo.id}:${preview.blob.path}` : null;
  const isInitialLoading = loadedSpaceSlug !== space.slug;

  const treePane = (
    <SpacesTree
      spaceSlug={space.slug}
      childrenByParent={childrenByParent}
      loadingDirs={loadingDirs}
      expandedPaths={expandedPaths}
      pinnedEntries={pinnedEntries}
      quota={quota}
      sortBy={sortBy}
      compactFolders={compactFolders}
      activeFilePath={activeFilePath}
      activeGitKey={activeGitKey}
      activePanel={rightPanel}
      gitRepos={gitRepos}
      gitTreeByKey={gitTreeByKey}
      loadingGitKeys={loadingGitKeys}
      cloudStores={cloudStores}
      isInitialLoading={isInitialLoading}
      onToggleDir={handleToggleDir}
      onExpandDir={handleExpandDir}
      onOpenFile={openEntry}
      onOpenPinned={(entry) => {
        if (entry.is_dir || entry.kind === "folder") {
          setRightPanel("preview");
          void revealPath(entry.rel_path);
        } else {
          openEntry(entry);
        }
      }}
      onTogglePin={(entry) => void handleTogglePin(entry)}
      onRenameEntry={handleRenameEntry}
      onMoveEntries={handleMoveEntries}
      onOpenMoveDialog={(paths) => {
        setMoveSourcePaths(paths);
        setMoveTargetInput(paths.length === 1 ? paths[0] : "");
      }}
      onBatchReindex={handleBatchReindex}
      onBatchTrash={handleBatchTrash}
      onDeleteSingle={(entry) => setPendingDelete(entry)}
      onDownloadFile={handleDownloadFile}
      onCopyUri={handleCopyFileUri}
      onMountToProject={openMountToProjectDialog}
      onCreateInDir={(mode, targetDir) => {
        setCreateTargetDir(targetDir);
        setCreatingMode(mode);
        setNewName("");
        setCreateError(null);
      }}
      onOpenUploadDialog={(targetDir) => {
        setUploadTargetDir(targetDir);
        setUploadDialogOpen(true);
      }}
      onUploadFilesToDir={(files, targetDir) => {
        void handleFileSelect(files, undefined, targetDir);
      }}
      onChangeSortBy={setSortBy}
      onToggleCompactFolders={() => setCompactFolders((prev) => !prev)}
      onRefresh={refreshTree}
      onOpenTrash={() => void openTrashDrawer()}
      onOpenCloudPanel={() => {
        setCloudSourcesRequested(true);
        setRightPanel("cloud");
        setMobilePane("detail");
      }}
      onOpenGitPanel={() => {
        setGitSourcesRequested(true);
        setRightPanel("git");
        setMobilePane("detail");
      }}
      onExpandCloudSection={() => setCloudSourcesRequested(true)}
      onExpandGitSection={() => setGitSourcesRequested(true)}
      onToggleGitFolder={(repo, dirPath) => void handleToggleGitFolder(repo, dirPath)}
      onOpenGitBlob={handleOpenGitBlob}
    />
  );

  const effectiveRightPanel: RightPanelMode =
    rightPanel === "git" && !gitEnabled
      ? "preview"
      : rightPanel === "cloud" && !cloudEnabled
        ? "preview"
        : rightPanel;

  const rightCanvasPane = (
    <ToneTransitionPanel
      activeKey={effectiveRightPanel}
      direction={effectiveRightPanel === "preview" ? -1 : 1}
      className="h-full"
    >
      {effectiveRightPanel === "git" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b border-[var(--tone-border)] pb-2.5">
            <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {isZh ? "Git 知识库管理" : "Git Knowledge Repositories"}
            </span>
            <ToneButton variant="ghost" size="xs" onClick={() => setRightPanel("preview")}>
              <ArrowLeft
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "返回文件预览" : "Back to Preview"}
            </ToneButton>
          </div>
          <Suspense
            fallback={
              <div className="py-6">
                <ToneSkeleton variant="text" lines={4} />
              </div>
            }
          >
            <SpacesGitTab
              spaceSlug={space.slug}
              onCountChange={() => setSourcesTick((n) => n + 1)}
              onNavigateUri={onNavigateUri}
            />
          </Suspense>
        </div>
      ) : effectiveRightPanel === "cloud" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b border-[var(--tone-border)] pb-2.5">
            <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {isZh ? "外部云盘与同步冲突" : "Cloud Drives & Sync Conflicts"}
            </span>
            <ToneButton variant="ghost" size="xs" onClick={() => setRightPanel("preview")}>
              <ArrowLeft
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "返回文件预览" : "Back to Preview"}
            </ToneButton>
          </div>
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
              onCountChange={() => setSourcesTick((n) => n + 1)}
              onOpenConflictFile={(relPath) => {
                setRightPanel("preview");
                void openByRelPath(relPath);
              }}
            />
          </Suspense>
        </div>
      ) : (
        <SpacesFilePreview
          spaceSlug={space.slug}
          preview={preview}
          loading={loadingPreview}
          draftContent={draftContent}
          saving={saving}
          autoEditPath={autoEditPath}
          onChangeDraft={setDraftContent}
          onSaveTextFile={handleSaveFile}
          onLoadSheetPage={(entry, sheet, offset) => loadSheetPage(entry, sheet, offset)}
          onOpenCollab={(uri, title) =>
            shellPluginRegistry.openResourceDrawer({
              spaceSlug: space.slug,
              uri,
              title,
              currentUserId,
              onNavigateUri,
              onOpenUri: (targetUri) => {
                const canonicalMarker = `fdb://${space.slug}/vfs/file/`;
                const legacyMarker = `fdb://${space.slug}/file/`;
                const marker = targetUri.startsWith(canonicalMarker)
                  ? canonicalMarker
                  : targetUri.startsWith(legacyMarker)
                    ? legacyMarker
                    : null;
                if (marker) {
                  const relPath = decodeURIComponent(targetUri.slice(marker.length));
                  shellPluginRegistry.closeResourceDrawer();
                  setRightPanel("preview");
                  void openByRelPath(relPath);
                } else if (onNavigateUri) {
                  shellPluginRegistry.closeResourceDrawer();
                  onNavigateUri(targetUri);
                }
              },
            })
          }
          onOpenRenameMove={(relPath) => {
            setMoveSourcePaths([relPath]);
            setMoveTargetInput(relPath);
          }}
          onOpenVersions={(relPath) => void openVersionsDrawer(relPath)}
          onReindexFile={(relPath, tier) => void handleReindexFile(relPath, tier)}
          onAskAiAboutFile={handleAskAiAboutFile}
          onRevealPath={(dirPath) => void revealPath(dirPath)}
          onOpenGitRepo={() => setRightPanel("git")}
          onNavigateUri={onNavigateUri}
        />
      )}
    </ToneTransitionPanel>
  );

  const mobileDetailTitle =
    rightPanel === "git"
      ? isZh
        ? "Git 知识库"
        : "Git Repositories"
      : rightPanel === "cloud"
        ? isZh
          ? "外部云盘"
          : "Cloud Drives"
        : activeFilePath
          ? activeFilePath.split("/").pop() || activeFilePath
          : activeGitKey
            ? activeGitKey.split("/").pop() || activeGitKey
            : isZh
              ? "文件预览"
              : "File Preview";

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <TonePageHeader
        title={space.name || t("nav.vault")}
        bordered={false}
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-1.5 sm:gap-2">
            <ToneButton
              variant={hasDirtyTextDraft ? "secondary" : "primary"}
              size="sm"
              className="tone-touch-target"
              disabled={Boolean(uploadProgress)}
              loading={Boolean(uploadProgress)}
              onClick={() => {
                setUploadTargetDir("");
                setUploadDialogOpen(true);
              }}
            >
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("vault.uploadFile")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="sm"
              className="tone-touch-target"
              onClick={() => {
                setCreateTargetDir("");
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
              className="tone-touch-target"
              onClick={() => {
                setCreateTargetDir("");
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
            <ToneButton
              variant="secondary"
              size="sm"
              className="tone-touch-target"
              onClick={() => onStartAgentInSpace(space.slug)}
            >
              <MessageSquarePlus
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("vault.askAssistant")}
            </ToneButton>
            <ToneTooltip content={t("vault.refreshDir")}>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                loading={isInitialLoading}
                onClick={refreshTree}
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
          </div>
        }
      />

      {/* Upload Progress Strip */}
      {uploadProgress && (
        <ToneCard
          variant="subtle"
          radius="md"
          role="status"
          aria-live="polite"
          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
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
        </ToneCard>
      )}

      {/* Hybrid KB Search Bar */}
      <SpacesSearchBar
        spaceSlug={space.slug}
        onOpenFileRelPath={(relPath) => {
          setRightPanel("preview");
          void openByRelPath(relPath);
        }}
        onNavigateUri={onNavigateUri}
      />

      {error && (
        <ToneAlert
          tone="destructive"
          title={
            lastFailedUpload
              ? toneLocale === "zh"
                ? "文件上传失败"
                : "Upload failed"
              : toneLocale === "zh"
                ? "知识库操作失败"
                : "Space action failed"
          }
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
                onClick={() =>
                  void handleFileSelect(
                    lastFailedUpload.files,
                    undefined,
                    lastFailedUpload.targetDir,
                  )
                }
              >
                {t("vault.retryUpload")}
              </ToneButton>
            ) : (
              <ToneButton variant="secondary" size="xs" onClick={refreshTree}>
                {t("common.refresh")}
              </ToneButton>
            )
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Unified Multi-Source Tree & Preview / Source Management Canvas */}
      {isDesktopMd ? (
        <ToneSplitPane
          className="h-[calc(100dvh-11.5rem)] min-h-[460px]"
          defaultRatio={0.32}
          minFirstPx={220}
          minSecondPx={300}
          stackBelow={768}
          storageKey="fdbase-spaces-split"
          collapsible="first"
          firstLabel={t("vault.tab.files")}
          secondLabel={td("vault.ext.previewMode")}
          locale={toneLocale}
          firstClassName="overflow-hidden"
          secondClassName="tone-scrollbar overflow-y-auto p-4 sm:p-5"
          first={treePane}
          second={rightCanvasPane}
        />
      ) : mobilePane === "tree" ? (
        <ToneCard radius="lg" className="min-h-[420px] min-w-0 max-w-full overflow-hidden">
          {treePane}
        </ToneCard>
      ) : (
        <div className="min-w-0 max-w-full space-y-3">
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-[var(--tone-border)] pb-2">
            <ToneButton
              variant="ghost"
              size="sm"
              className="tone-touch-target -ml-1 min-h-11 shrink-0 gap-1.5 px-2"
              onClick={() => setMobilePane("tree")}
            >
              <ArrowLeft
                className="h-4 w-4 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{isZh ? "返回目录" : "Back to Files"}</span>
            </ToneButton>
            <span className="min-w-0 truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
              {mobileDetailTitle}
            </span>
          </div>
          <div className="min-h-[340px] min-w-0 max-w-full">{rightCanvasPane}</div>
        </div>
      )}

      {/* Drag & Drop File Upload Dialog */}
      <ToneDialog
        open={uploadDialogOpen}
        onClose={() => {
          if (!uploadProgress) setUploadDialogOpen(false);
        }}
        closeDisabled={Boolean(uploadProgress)}
        title={
          uploadTargetDir ? `${t("vault.uploadFile")} · ${uploadTargetDir}/` : t("vault.uploadFile")
        }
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
          onFilesSelected={(files) => void handleFileSelect(files, undefined, uploadTargetDir)}
          onRemoveFile={(id) => setUploadQueue((prev) => prev.filter((item) => item.id !== id))}
          onRetryFile={handleRetryUploadItem}
          locale={toneLocale}
        />
      </ToneDialog>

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
          {mountError && (
            <ToneAlert
              tone="destructive"
              title={isZh ? "挂载到项目失败" : "Could not mount to project"}
              dismissible
              onDismiss={() => setMountError(null)}
            >
              {mountError}
            </ToneAlert>
          )}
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

      {/* Rename / Move (Single or Batch) Dialog */}
      <ToneDialog
        open={moveSourcePaths !== null}
        onClose={() => {
          if (!moving) setMoveSourcePaths(null);
        }}
        closeDisabled={moving}
        title={
          moveSourcePaths && moveSourcePaths.length > 1
            ? isZh
              ? `批量移动 ${moveSourcePaths.length} 项`
              : `Move ${moveSourcePaths.length} Items`
            : td("vault.ext.renameMoveTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={moving}
              onClick={() => setMoveSourcePaths(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={moving}
              disabled={
                moveSourcePaths?.length === 1 &&
                (!moveTargetInput.trim() || moveTargetInput.trim() === moveSourcePaths[0])
              }
              onClick={() => void handleMoveDialogSubmit()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="move-file-target" required={moveSourcePaths?.length === 1}>
            {moveSourcePaths && moveSourcePaths.length > 1
              ? isZh
                ? "目标目录路径（留空表示根目录）"
                : "Target folder path (empty for root)"
              : td("vault.ext.targetPath")}
          </ToneLabel>
          <ToneInput
            id="move-file-target"
            value={moveTargetInput}
            onChange={(e) => setMoveTargetInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                e.preventDefault();
                void handleMoveDialogSubmit();
              }
            }}
            placeholder={
              moveSourcePaths && moveSourcePaths.length > 1
                ? isZh
                  ? "例如 docs/2026"
                  : "e.g. docs/2026"
                : undefined
            }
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
            title={isZh ? "版本历史加载失败" : "Could not load versions"}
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
            title={isZh ? "回收站加载失败" : "Could not load trash"}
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
        title={
          createTargetDir
            ? `${creatingMode === "folder" ? t("vault.newFolder") : t("vault.newDoc")} · ${createTargetDir}/`
            : creatingMode === "folder"
              ? t("vault.newFolder")
              : t("vault.newDoc")
        }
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
        title={
          pendingDelete && (pendingDelete.is_dir || pendingDelete.kind === "folder")
            ? t("vault.deleteFolderTitle")
            : t("vault.deleteFileTitle")
        }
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
