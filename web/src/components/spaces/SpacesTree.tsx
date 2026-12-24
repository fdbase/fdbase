import {
  ArrowUpDown,
  Briefcase,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FilePlus2,
  FolderInput,
  FolderPlus,
  FoldVertical,
  Link2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { EcosystemLogo } from "@/components/ProviderLogo";
import { ToneButton } from "@/components/ui/button";
import { ToneContextMenu } from "@/components/ui/context-menu";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  SearchRadarIllustration,
  SpacesVaultIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import type { GitTreeEntry, KBQuota, KBTreeEntry } from "@/lib/api-kb";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { AssetStoreItem, GitRepository } from "@/types";
import {
  type FlattenedTreeRow,
  type TreeSortBy,
  flattenVisibleTree,
  getRenameSelectionEnd,
  isDescendantOrSamePath,
  resolveEntryFileStatus,
  resolveEntryFolderVariant,
  validateEntryName,
} from "./kb-tree-utils";
import { formatBytes } from "./space-utils";
import { useFixedVirtualList } from "./useFixedVirtualList";

const ROW_HEIGHT = 32;
const SPRING_OPEN_MS = 600;
const TYPEAHEAD_RESET_MS = 500;
const INTERNAL_DRAG_MIME = "application/x-fdbase-kb-paths";

export interface SpacesTreeProps {
  spaceSlug: string;
  childrenByParent: Record<string, KBTreeEntry[]>;
  loadingDirs: ReadonlySet<string>;
  expandedPaths: ReadonlySet<string>;
  pinnedEntries: KBTreeEntry[];
  quota: KBQuota;
  sortBy: TreeSortBy;
  compactFolders: boolean;
  activeFilePath: string | null;
  activeGitKey: string | null;
  activePanel: "preview" | "git" | "cloud";
  gitRepos: GitRepository[];
  gitTreeByKey: Record<string, GitTreeEntry[]>;
  loadingGitKeys: ReadonlySet<string>;
  cloudStores: AssetStoreItem[];
  isInitialLoading: boolean;
  onToggleDir: (relPath: string) => void;
  onExpandDir: (relPath: string) => void;
  onOpenFile: (entry: KBTreeEntry) => void;
  onOpenPinned: (entry: KBTreeEntry) => void;
  onTogglePin: (entry: KBTreeEntry) => void;
  onRenameEntry: (fromPath: string, nextName: string) => Promise<boolean>;
  onMoveEntries: (paths: string[], targetDir: string) => Promise<void>;
  onOpenMoveDialog: (paths: string[]) => void;
  onBatchReindex: (paths: string[]) => Promise<void>;
  onBatchTrash: (paths: string[]) => Promise<void>;
  onDeleteSingle: (entry: KBTreeEntry) => void;
  onDownloadFile: (entry: KBTreeEntry) => void;
  onCopyUri: (relPath: string) => void;
  onMountToProject: (entry: KBTreeEntry) => void;
  onCreateInDir: (mode: "file" | "folder", targetDir: string) => void;
  onOpenUploadDialog: (targetDir: string) => void;
  onUploadFilesToDir: (files: FileList | File[], targetDir: string) => void;
  onChangeSortBy: (next: TreeSortBy) => void;
  onToggleCompactFolders: () => void;
  onRefresh: () => void;
  onOpenTrash: () => void;
  onOpenCloudPanel: (storeId?: string) => void;
  onOpenGitPanel: (repoId?: string) => void;
  onExpandCloudSection?: () => void;
  onExpandGitSection?: () => void;
  onToggleGitFolder: (repo: GitRepository, dirPath: string) => void;
  onOpenGitBlob: (repo: GitRepository, filePath: string) => void;
}

type DragMode = "idle" | "internal" | "external";

interface TreeInlineInputProps {
  initialName: string;
  isDir: boolean;
  isZh: boolean;
  onCommit: (nextName: string) => Promise<void>;
  onCancel: () => void;
}

function TreeInlineInput({ initialName, isDir, isZh, onCommit, onCancel }: TreeInlineInputProps) {
  const [value, setValue] = useState(initialName);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const committedRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const end = getRenameSelectionEnd(initialName, isDir);
    el.setSelectionRange(0, end);
  }, [initialName, isDir]);

  const submit = async () => {
    if (committedRef.current || submitting) return;
    const trimmed = value.trim();
    if (trimmed === initialName) {
      committedRef.current = true;
      onCancel();
      return;
    }
    const check = validateEntryName(trimmed);
    if (!check.valid) {
      setErrMsg(
        check.reason === "slash"
          ? isZh
            ? "名称不能包含斜杠"
            : "Name cannot contain slashes"
          : isZh
            ? "名称无效"
            : "Invalid name",
      );
      return;
    }
    committedRef.current = true;
    setSubmitting(true);
    try {
      await onCommit(trimmed);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="relative flex min-w-0 flex-1 items-center"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <ToneInput
        ref={inputRef}
        type="text"
        size="sm"
        value={value}
        disabled={submitting}
        aria-label={isZh ? "重命名" : "Rename"}
        error={Boolean(errMsg)}
        onChange={(e) => {
          setValue(e.target.value);
          if (errMsg) setErrMsg(null);
        }}
        onBlur={() => {
          void submit();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (isImeComposing(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            committedRef.current = true;
            onCancel();
          }
        }}
        className="h-8 w-full min-w-0 px-1.5 sm:h-6 sm:text-[length:var(--tone-text-xs)]"
      />
      {errMsg && (
        <span className="pointer-events-none absolute top-full left-0 z-20 mt-0.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-danger-solid)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-on-danger)]">
          {errMsg}
        </span>
      )}
    </div>
  );
}

interface GitSubtreeProps {
  repo: GitRepository;
  dirPath: string;
  depth: number;
  expandedGitKeys: ReadonlySet<string>;
  gitTreeByKey: Record<string, GitTreeEntry[]>;
  loadingGitKeys: ReadonlySet<string>;
  activeGitKey: string | null;
  onToggleFolder: (repo: GitRepository, dirPath: string) => void;
  onOpenBlob: (repo: GitRepository, filePath: string) => void;
}

function GitSubtree({
  repo,
  dirPath,
  depth,
  expandedGitKeys,
  gitTreeByKey,
  loadingGitKeys,
  activeGitKey,
  onToggleFolder,
  onOpenBlob,
}: GitSubtreeProps) {
  const key = `${repo.id}:${dirPath}`;
  const items = gitTreeByKey[key] ?? [];
  const loading = loadingGitKeys.has(key);

  if (loading && items.length === 0) {
    return (
      <div className="py-1" style={{ paddingLeft: `${depth * 14 + 26}px` }}>
        <ToneSkeleton className="h-3.5 w-24" />
      </div>
    );
  }

  const sorted = [...items].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "tree" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  return (
    <>
      {sorted.map((entry) => {
        const isDir = entry.kind === "tree";
        const childKey = `${repo.id}:${entry.path}`;
        const isExpanded = isDir && expandedGitKeys.has(childKey);
        const isSelected = !isDir && activeGitKey === childKey;
        return (
          <div key={childKey}>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                if (isDir) {
                  onToggleFolder(repo, entry.path);
                } else {
                  onOpenBlob(repo, entry.path);
                }
              }}
              style={{ paddingLeft: `${depth * 14 + 10}px` }}
              className={toneCn(
                "h-7 w-full justify-start gap-1.5 pr-2 text-left text-[length:var(--tone-text-xs)]",
                isSelected
                  ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                  : "font-normal text-[var(--tone-ink-secondary)]",
              )}
            >
              {isDir ? (
                isExpanded ? (
                  <ChevronDown
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : (
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )
              ) : (
                <span className="w-3.5 shrink-0" />
              )}
              <FileTypeIcon
                fileName={entry.name}
                isDir={isDir}
                folderVariant={isDir ? (isExpanded ? "open" : "closed") : undefined}
                size="sm"
              />
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            </ToneButton>
            {isExpanded && (
              <GitSubtree
                repo={repo}
                dirPath={entry.path}
                depth={depth + 1}
                expandedGitKeys={expandedGitKeys}
                gitTreeByKey={gitTreeByKey}
                loadingGitKeys={loadingGitKeys}
                activeGitKey={activeGitKey}
                onToggleFolder={onToggleFolder}
                onOpenBlob={onOpenBlob}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

export function SpacesTree({
  spaceSlug: _spaceSlug,
  childrenByParent,
  loadingDirs,
  expandedPaths,
  pinnedEntries,
  quota,
  sortBy,
  compactFolders,
  activeFilePath,
  activeGitKey,
  activePanel,
  gitRepos,
  gitTreeByKey,
  loadingGitKeys,
  cloudStores,
  isInitialLoading,
  onToggleDir,
  onExpandDir,
  onOpenFile,
  onOpenPinned,
  onTogglePin,
  onRenameEntry,
  onMoveEntries,
  onOpenMoveDialog,
  onBatchReindex,
  onBatchTrash,
  onDeleteSingle,
  onDownloadFile,
  onCopyUri,
  onMountToProject,
  onCreateInDir,
  onOpenUploadDialog,
  onUploadFilesToDir,
  onChangeSortBy,
  onToggleCompactFolders,
  onRefresh,
  onOpenTrash,
  onOpenCloudPanel,
  onOpenGitPanel,
  onExpandCloudSection,
  onExpandGitSection,
  onToggleGitFolder,
  onOpenGitBlob,
}: SpacesTreeProps) {
  const { toneLocale } = useI18n();
  const isZh = toneLocale === "zh";
  const { refineryEnabled, isExtensionEnabled } = useShellCapabilities();
  const gitEnabled = isExtensionEnabled("mod-git-kb", ["ext-git-kb", "ext-git", "git-kb", "gitkb"]);
  const cloudEnabled = isExtensionEnabled("mod-cloud-assets", [
    "ext-cloud-assets",
    "cloud-assets",
    "cloudassets",
  ]);
  const projectsEnabled = isExtensionEnabled("mod-projects", ["ext-projects", "projects"]);

  const [filterQuery, setFilterQuery] = useState("");
  const [sectionOpen, setSectionOpen] = useState({
    pinned: true,
    files: true,
    cloud: activePanel === "cloud",
    git: activePanel === "git",
  });

  // Selection, focus & inline rename state
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [focusedPath, setFocusedPath] = useState<string | null>(activeFilePath);
  const lastClickedIndexRef = useRef<number | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  // Typeahead prefix jump state (500ms)
  const typeaheadBufRef = useRef("");
  const typeaheadTimerRef = useRef<number | null>(null);

  // Dual-mode drag state machine (mutually exclusive: idle | internal | external)
  const [dragMode, setDragMode] = useState<DragMode>("idle");
  const internalDraggedRef = useRef<string[]>([]);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const springTimerRef = useRef<number | null>(null);
  const springTargetRef = useRef<string | null>(null);

  // Git expanded folders local state
  const [expandedGitKeys, setExpandedGitKeys] = useState<Set<string>>(() => new Set());

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (springTimerRef.current !== null) window.clearTimeout(springTimerRef.current);
      if (typeaheadTimerRef.current !== null) window.clearTimeout(typeaheadTimerRef.current);
    };
  }, []);

  // Derive effective pinned list: server pinned + auto-promoted MEMORY.md & skills/ from root
  const effectivePinned = useMemo(() => {
    const map = new Map<string, KBTreeEntry>();
    const rootItems = childrenByParent[""] ?? [];
    for (const item of rootItems) {
      const lower = item.rel_path.toLowerCase();
      if (lower === "memory.md" || lower === "skills") {
        map.set(item.rel_path, { ...item, pinned: true });
      }
    }
    for (const p of pinnedEntries) {
      map.set(p.rel_path, p);
    }
    return Array.from(map.values());
  }, [childrenByParent, pinnedEntries]);

  const flattenedRows = useMemo(
    () =>
      flattenVisibleTree({
        childrenByParent,
        expandedPaths,
        sortBy,
        compactFolders,
        filterQuery,
      }),
    [childrenByParent, compactFolders, expandedPaths, filterQuery, sortBy],
  );

  const virtual = useFixedVirtualList({
    totalCount: flattenedRows.length,
    rowHeight: ROW_HEIGHT,
    overscan: 8,
    containerRef: scrollContainerRef,
  });

  const visibleSlice = useMemo(
    () => flattenedRows.slice(virtual.startIndex, virtual.endIndex),
    [flattenedRows, virtual.endIndex, virtual.startIndex],
  );

  // Sync focus with activeFilePath when external reveal occurs
  const [prevActiveFilePath, setPrevActiveFilePath] = useState<string | null>(activeFilePath);
  if (activeFilePath !== prevActiveFilePath) {
    setPrevActiveFilePath(activeFilePath);
    if (activeFilePath) {
      setFocusedPath(activeFilePath);
    }
  }

  useEffect(() => {
    if (!activeFilePath) return;
    const idx = flattenedRows.findIndex((r) => r.relPath === activeFilePath);
    if (idx >= 0) {
      virtual.scrollToIndex(idx, "nearest");
    }
  }, [activeFilePath, flattenedRows, virtual]);

  const clearSpringTimer = useCallback(() => {
    if (springTimerRef.current !== null) {
      window.clearTimeout(springTimerRef.current);
      springTimerRef.current = null;
    }
    springTargetRef.current = null;
  }, []);

  const scheduleSpringOpen = useCallback(
    (folderPath: string) => {
      if (expandedPaths.has(folderPath)) {
        clearSpringTimer();
        return;
      }
      if (springTargetRef.current === folderPath) return;
      clearSpringTimer();
      springTargetRef.current = folderPath;
      springTimerRef.current = window.setTimeout(() => {
        springTimerRef.current = null;
        springTargetRef.current = null;
        onExpandDir(folderPath);
      }, SPRING_OPEN_MS);
    },
    [clearSpringTimer, expandedPaths, onExpandDir],
  );

  const resetDragState = useCallback(() => {
    clearSpringTimer();
    setDragMode("idle");
    setDropTargetDir(null);
    internalDraggedRef.current = [];
  }, [clearSpringTimer]);

  const isInternalDropAllowed = useCallback((targetDir: string) => {
    const dragged = internalDraggedRef.current;
    if (dragged.length === 0) return false;
    for (const src of dragged) {
      if (isDescendantOrSamePath(src, targetDir)) return false;
      const slash = src.lastIndexOf("/");
      const srcParent = slash > 0 ? src.slice(0, slash) : "";
      if (srcParent === targetDir) return false;
    }
    return true;
  }, []);

  const handleRowClick = (e: MouseEvent, row: FlattenedTreeRow<KBTreeEntry>, index: number) => {
    if (renamingPath === row.relPath) return;
    setFocusedPath(row.relPath);

    if (e.shiftKey && lastClickedIndexRef.current !== null) {
      const start = Math.min(lastClickedIndexRef.current, index);
      const end = Math.max(lastClickedIndexRef.current, index);
      const next = new Set(selectedPaths);
      for (let i = start; i <= end; i += 1) {
        const item = flattenedRows[i];
        if (item) next.add(item.relPath);
      }
      setSelectedPaths(next);
      return;
    }

    if (e.metaKey || e.ctrlKey) {
      const next = new Set(selectedPaths);
      if (next.has(row.relPath)) {
        next.delete(row.relPath);
      } else {
        next.add(row.relPath);
      }
      setSelectedPaths(next);
      lastClickedIndexRef.current = index;
      return;
    }

    // Normal single click
    if (selectedPaths.size > 0) {
      setSelectedPaths(new Set());
    }
    lastClickedIndexRef.current = index;
    if (row.isDir) {
      onToggleDir(row.relPath);
    } else {
      onOpenFile(row.entry);
    }
  };

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (renamingPath || flattenedRows.length === 0) return;

    const currentIdx = Math.max(
      0,
      flattenedRows.findIndex((r) => r.relPath === focusedPath),
    );
    const currentRow = flattenedRows[currentIdx];

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSelectedPaths(new Set(flattenedRows.map((r) => r.relPath)));
      return;
    }

    if (e.key === "Escape" && selectedPaths.size > 0) {
      e.preventDefault();
      setSelectedPaths(new Set());
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const nextIdx = Math.min(flattenedRows.length - 1, currentIdx + 1);
      setFocusedPath(flattenedRows[nextIdx].relPath);
      virtual.scrollToIndex(nextIdx, "nearest");
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      const prevIdx = Math.max(0, currentIdx - 1);
      setFocusedPath(flattenedRows[prevIdx].relPath);
      virtual.scrollToIndex(prevIdx, "nearest");
      return;
    }

    if (e.key === "Home") {
      e.preventDefault();
      setFocusedPath(flattenedRows[0].relPath);
      virtual.scrollToIndex(0, "start");
      return;
    }

    if (e.key === "End") {
      e.preventDefault();
      const last = flattenedRows.length - 1;
      setFocusedPath(flattenedRows[last].relPath);
      virtual.scrollToIndex(last, "nearest");
      return;
    }

    if (e.key === "ArrowRight" && currentRow) {
      e.preventDefault();
      if (currentRow.isDir) {
        if (!currentRow.isExpanded) {
          onExpandDir(currentRow.relPath);
        } else if (currentIdx + 1 < flattenedRows.length) {
          const nextRow = flattenedRows[currentIdx + 1];
          if (nextRow.depth > currentRow.depth) {
            setFocusedPath(nextRow.relPath);
            virtual.scrollToIndex(currentIdx + 1, "nearest");
          }
        }
      }
      return;
    }

    if (e.key === "ArrowLeft" && currentRow) {
      e.preventDefault();
      if (currentRow.isDir && currentRow.isExpanded) {
        onToggleDir(currentRow.relPath);
      } else if (currentRow.parentPath) {
        const parentIdx = flattenedRows.findIndex((r) => r.relPath === currentRow.parentPath);
        if (parentIdx >= 0) {
          setFocusedPath(flattenedRows[parentIdx].relPath);
          virtual.scrollToIndex(parentIdx, "nearest");
        }
      }
      return;
    }

    if ((e.key === "Enter" || e.key === " ") && currentRow) {
      e.preventDefault();
      if (currentRow.isDir) {
        onToggleDir(currentRow.relPath);
      } else {
        onOpenFile(currentRow.entry);
      }
      return;
    }

    if (e.key === "F2" && currentRow) {
      e.preventDefault();
      setRenamingPath(currentRow.relPath);
      return;
    }

    if ((e.key === "Delete" || e.key === "Backspace") && currentRow) {
      e.preventDefault();
      if (selectedPaths.size > 1) {
        void handleBatchTrashAction();
      } else {
        onDeleteSingle(currentRow.entry);
      }
      return;
    }

    // 500ms Typeahead prefix jump
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      typeaheadBufRef.current += e.key.toLowerCase();
      if (typeaheadTimerRef.current !== null) window.clearTimeout(typeaheadTimerRef.current);
      typeaheadTimerRef.current = window.setTimeout(() => {
        typeaheadBufRef.current = "";
      }, TYPEAHEAD_RESET_MS);
      const needle = typeaheadBufRef.current;
      const matchIdx = flattenedRows.findIndex((r) =>
        r.displayName.toLowerCase().startsWith(needle),
      );
      if (matchIdx >= 0) {
        setFocusedPath(flattenedRows[matchIdx].relPath);
        virtual.scrollToIndex(matchIdx, "nearest");
      }
    }
  };

  const handleBatchTrashAction = async () => {
    const paths = Array.from(selectedPaths);
    if (paths.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      await onBatchTrash(paths);
      setSelectedPaths(new Set());
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchReindexAction = async () => {
    if (!refineryEnabled) return;
    const paths = Array.from(selectedPaths);
    if (paths.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      await onBatchReindex(paths);
      setSelectedPaths(new Set());
    } finally {
      setBatchBusy(false);
    }
  };

  const handleRowDragStart = (e: DragEvent, row: FlattenedTreeRow<KBTreeEntry>) => {
    if (renamingPath === row.relPath) {
      e.preventDefault();
      return;
    }
    const paths = selectedPaths.has(row.relPath) ? Array.from(selectedPaths) : [row.relPath];
    internalDraggedRef.current = paths;
    setDragMode("internal");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(INTERNAL_DRAG_MIME, JSON.stringify(paths));
    e.dataTransfer.setData("text/plain", paths.join("\n"));
  };

  const handleFolderDragOver = (e: DragEvent, targetDir: string, isClosedFolder: boolean) => {
    const hasExternalFiles =
      dragMode !== "internal" && Array.from(e.dataTransfer.types ?? []).includes("Files");

    if (hasExternalFiles) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "copy";
      if (dragMode !== "external") setDragMode("external");
      if (dropTargetDir !== targetDir) setDropTargetDir(targetDir);
      if (isClosedFolder && targetDir) scheduleSpringOpen(targetDir);
      return;
    }

    if (dragMode === "internal") {
      if (isInternalDropAllowed(targetDir)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        if (dropTargetDir !== targetDir) setDropTargetDir(targetDir);
        if (isClosedFolder && targetDir) scheduleSpringOpen(targetDir);
      } else {
        e.dataTransfer.dropEffect = "none";
      }
    }
  };

  const handleFolderDrop = (e: DragEvent, targetDir: string) => {
    e.preventDefault();
    e.stopPropagation();

    if (dragMode === "external" || (dragMode !== "internal" && e.dataTransfer.files?.length)) {
      const files = e.dataTransfer.files;
      resetDragState();
      if (files && files.length > 0) {
        onUploadFilesToDir(files, targetDir);
      }
      return;
    }

    if (dragMode === "internal") {
      const dragged = [...internalDraggedRef.current];
      const allowed = isInternalDropAllowed(targetDir);
      resetDragState();
      if (allowed && dragged.length > 0) {
        setSelectedPaths(new Set());
        void onMoveEntries(dragged, targetDir);
      }
    }
  };

  const sortMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "sort-name",
        label: `${sortBy === "name" ? "✓ " : ""}${isZh ? "按名称排序" : "Sort by Name"}`,
        onSelect: () => onChangeSortBy("name"),
      },
      {
        id: "sort-updated",
        label: `${sortBy === "updated" ? "✓ " : ""}${isZh ? "按更新时间" : "Sort by Updated"}`,
        onSelect: () => onChangeSortBy("updated"),
      },
      {
        id: "sort-size",
        label: `${sortBy === "size" ? "✓ " : ""}${isZh ? "按文件大小" : "Sort by Size"}`,
        onSelect: () => onChangeSortBy("size"),
      },
      { type: "separator" },
      {
        id: "compact-folders",
        label: `${compactFolders ? "✓ " : ""}${isZh ? "折叠单子目录" : "Compact Folders"}`,
        icon: (
          <FoldVertical
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
        onSelect: onToggleCompactFolders,
      },
    ],
    [compactFolders, isZh, onChangeSortBy, onToggleCompactFolders, sortBy],
  );

  const activeTargetDir = useMemo(() => {
    if (!focusedPath) return "";
    const row = flattenedRows.find((r) => r.relPath === focusedPath);
    if (!row) return "";
    return row.isDir ? row.relPath : row.parentPath;
  }, [flattenedRows, focusedPath]);

  const toggleGitExpand = (repo: GitRepository, dirPath: string) => {
    const key = `${repo.id}:${dirPath}`;
    setExpandedGitKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
        onToggleGitFolder(repo, dirPath);
      }
      return next;
    });
  };

  const quotaPercent =
    quota.limit_bytes > 0
      ? Math.min(100, Math.round((quota.used_bytes / quota.limit_bytes) * 100))
      : 0;

  return (
    <div
      className="relative flex h-full min-h-[360px] min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)]"
      onDragEnd={resetDragState}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        if (dragMode === "external") resetDragState();
      }}
    >
      {/* Top Minimal Tree Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--tone-border)] px-2.5 py-2 sm:flex-nowrap">
        <ToneInputGroup size="sm" className="min-w-0 flex-1 basis-[160px]">
          <ToneInputGroupAddon align="inline-start">
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneInputGroupAddon>
          <ToneInput
            size="sm"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={isZh ? "过滤目录与文件…" : "Filter files…"}
            aria-label={isZh ? "过滤目录与文件" : "Filter files"}
            className="sm:h-7 sm:text-[length:var(--tone-text-xs)]"
          />
          {filterQuery && (
            <ToneInputGroupAddon align="inline-end">
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={() => setFilterQuery("")}
                aria-label={isZh ? "清除过滤" : "Clear filter"}
                className="h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
              >
                <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </ToneInputGroupAddon>
          )}
        </ToneInputGroup>

        <div className="flex shrink-0 items-center gap-0.5">
          <ToneTooltip content={isZh ? "新建文档" : "New Doc"}>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={isZh ? "新建文档" : "New Doc"}
              onClick={() => onCreateInDir("file", activeTargetDir)}
              className="h-7 w-7"
            >
              <FilePlus2
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </ToneTooltip>
          <ToneTooltip content={isZh ? "新建文件夹" : "New Folder"}>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={isZh ? "新建文件夹" : "New Folder"}
              onClick={() => onCreateInDir("folder", activeTargetDir)}
              className="h-7 w-7"
            >
              <FolderPlus
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </ToneTooltip>
          <ToneTooltip content={isZh ? "上传文件" : "Upload"}>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={isZh ? "上传文件" : "Upload"}
              onClick={() => onOpenUploadDialog(activeTargetDir)}
              className="h-7 w-7"
            >
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          </ToneTooltip>
          <ToneDropdownMenu
            items={sortMenuItems}
            locale={toneLocale}
            align="end"
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={isZh ? "排序与视图选项" : "Sort & View Options"}
                className="h-7 w-7"
              >
                <ArrowUpDown
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            }
          />
          <ToneTooltip content={isZh ? "刷新" : "Refresh"}>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={isZh ? "刷新" : "Refresh"}
              onClick={onRefresh}
              className="h-7 w-7"
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </ToneTooltip>
        </div>
      </div>

      {/* Section 1: Pinned / Quick Access */}
      {effectivePinned.length > 0 && (
        <div className="shrink-0 border-b border-[var(--tone-border-subtle)] px-2 py-1.5">
          <ToneButton
            variant="ghost"
            size="xs"
            aria-expanded={sectionOpen.pinned}
            onClick={() => setSectionOpen((s) => ({ ...s, pinned: !s.pinned }))}
            className="h-auto w-full justify-between px-1.5 py-1 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
          >
            <span className="flex items-center gap-1">
              {sectionOpen.pinned ? (
                <ChevronDown
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ) : (
                <ChevronRight
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
              {isZh ? "快捷入口" : "Pinned"}
            </span>
            <span className="tone-tabular">{effectivePinned.length}</span>
          </ToneButton>
          <ToneCollapse open={sectionOpen.pinned}>
            <ToneScrollArea maxHeight="8rem" className="mt-0.5" viewportClassName="space-y-0.5">
              {effectivePinned.map((item) => {
                const isSelected = activePanel === "preview" && activeFilePath === item.rel_path;
                const isDir = item.is_dir || item.kind === "folder";
                return (
                  <div
                    key={`pinned:${item.rel_path}`}
                    className={toneCn(
                      "group flex h-7 items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-2 transition-colors duration-[var(--tone-dur-instant)]",
                      isSelected
                        ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                    )}
                  >
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenPinned(item)}
                      className="h-full min-w-0 flex-1 justify-start gap-2 px-0 text-left text-[length:var(--tone-text-xs)] font-medium hover:bg-transparent"
                    >
                      <FileTypeIcon
                        fileName={item.name}
                        mimeType={item.mime_type}
                        isDir={isDir}
                        folderVariant={isDir ? "pinned" : undefined}
                        status={
                          isDir
                            ? null
                            : resolveEntryFileStatus(item, { includeRefinery: refineryEnabled })
                        }
                        size="sm"
                      />
                      <span className="truncate">{item.name}</span>
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onTogglePin(item)}
                      aria-label={isZh ? "取消置顶" : "Unpin"}
                      className="tone-hover-reveal h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    >
                      <PinOff
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                );
              })}
            </ToneScrollArea>
          </ToneCollapse>
        </div>
      )}

      {/* Section 2: Space Files (Virtualized Multi-Level Directory Tree) */}
      <div className="flex min-h-[160px] flex-1 flex-col border-b border-[var(--tone-border-subtle)]">
        <div className="flex shrink-0 items-center justify-between px-3.5 pt-2 pb-1">
          <ToneButton
            variant="ghost"
            size="xs"
            aria-expanded={sectionOpen.files}
            onClick={() => setSectionOpen((s) => ({ ...s, files: !s.files }))}
            className="h-auto gap-1 px-0 py-0 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
          >
            {sectionOpen.files ? (
              <ChevronDown className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ) : (
              <ChevronRight
                className="h-3 w-3"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            )}
            {isZh ? "空间文件" : "Space Files"}
          </ToneButton>
          <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {flattenedRows.length}
          </span>
        </div>

        {sectionOpen.files && (
          <div
            ref={scrollContainerRef}
            role="tree"
            aria-label={isZh ? "空间文件目录树" : "Space file tree"}
            aria-multiselectable="true"
            tabIndex={0}
            onKeyDown={handleTreeKeyDown}
            onDragOver={(e) => handleFolderDragOver(e, "", false)}
            onDrop={(e) => handleFolderDrop(e, "")}
            className={toneCn(
              "tone-scrollbar tone-focus relative min-h-0 flex-1 overflow-y-auto px-1.5 pb-2",
              dropTargetDir === "" &&
                dragMode !== "idle" &&
                "bg-[var(--tone-bg-selected)]/30 ring-1 ring-inset ring-[var(--tone-accent)]",
            )}
          >
            {/* Root drop banner when dragging externally or moving to root */}
            {dropTargetDir === "" && dragMode !== "idle" && (
              <div className="tone-pulse-calm pointer-events-none sticky top-1 z-10 mx-1 mb-1 rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-2.5 py-1.5 text-center text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent-ink)] ring-1 ring-[var(--tone-accent)]">
                {dragMode === "external"
                  ? isZh
                    ? "释放上传至根目录 /"
                    : "Drop to upload to root /"
                  : isZh
                    ? "释放移动至根目录 /"
                    : "Drop to move to root /"}
              </div>
            )}

            {isInitialLoading && flattenedRows.length === 0 ? (
              <div className="space-y-2 px-2.5 py-2">
                {[0, 1, 2, 3, 4].map((idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <ToneSkeleton className="h-4 w-4 shrink-0" />
                    <ToneSkeleton className={idx % 2 === 0 ? "h-3.5 w-3/5" : "h-3.5 w-2/5"} />
                  </div>
                ))}
              </div>
            ) : flattenedRows.length === 0 ? (
              <div className="px-2 py-4">
                <ToneEmptyState
                  compact
                  illustration={
                    filterQuery ? (
                      <SearchRadarIllustration size="sm" animated />
                    ) : (
                      <SpacesVaultIllustration size="sm" animated />
                    )
                  }
                  title={
                    filterQuery
                      ? isZh
                        ? "没有匹配的目录或文件"
                        : "No matching files or folders"
                      : isZh
                        ? "空间目录为空"
                        : "Empty space"
                  }
                  description={
                    filterQuery
                      ? undefined
                      : isZh
                        ? "拖拽文件到此处上传，或新建文档开始构建知识库"
                        : "Drag files here to upload, or create a new document"
                  }
                  action={
                    !filterQuery ? (
                      <div className="flex items-center gap-1.5">
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() => onOpenUploadDialog("")}
                        >
                          {isZh ? "上传" : "Upload"}
                        </ToneButton>
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() => onCreateInDir("file", "")}
                        >
                          {isZh ? "新建文档" : "New Doc"}
                        </ToneButton>
                      </div>
                    ) : undefined
                  }
                />
              </div>
            ) : (
              <div style={{ height: `${virtual.totalHeight}px`, position: "relative" }}>
                <div
                  style={{
                    transform: `translateY(${virtual.offsetTop}px)`,
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                  }}
                >
                  {visibleSlice.map((row, localIdx) => {
                    const globalIdx = virtual.startIndex + localIdx;
                    const isSelected =
                      selectedPaths.has(row.relPath) ||
                      (selectedPaths.size === 0 &&
                        activePanel === "preview" &&
                        activeFilePath === row.relPath);
                    const isFocused = focusedPath === row.relPath;
                    const isLoadingThisDir = row.isDir && loadingDirs.has(row.relPath);
                    const isRenaming = renamingPath === row.relPath;
                    const isDropHighlight =
                      dragMode !== "idle" && row.isDir && dropTargetDir === row.relPath;
                    const loadedChildren = childrenByParent[row.relPath];
                    const folderVariant = row.isDir
                      ? resolveEntryFolderVariant(row.entry, row.isExpanded, loadedChildren?.length)
                      : undefined;
                    const fileStatus = row.isDir
                      ? null
                      : resolveEntryFileStatus(row.entry, { includeRefinery: refineryEnabled });

                    const contextItems: ToneDropdownMenuItem[] = [
                      {
                        id: "open",
                        label: row.isDir
                          ? row.isExpanded
                            ? isZh
                              ? "折叠文件夹"
                              : "Collapse Folder"
                            : isZh
                              ? "展开文件夹"
                              : "Expand Folder"
                          : isZh
                            ? "打开预览"
                            : "Open Preview",
                        icon: (
                          <ExternalLink
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => {
                          if (row.isDir) onToggleDir(row.relPath);
                          else onOpenFile(row.entry);
                        },
                      },
                      ...(row.isDir
                        ? [
                            {
                              id: "new-file-here",
                              label: isZh ? "在此新建文档" : "New Doc Here",
                              icon: (
                                <FilePlus2
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ),
                              onSelect: () => onCreateInDir("file", row.relPath),
                            },
                            {
                              id: "new-folder-here",
                              label: isZh ? "在此新建文件夹" : "New Folder Here",
                              icon: (
                                <FolderPlus
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ),
                              onSelect: () => onCreateInDir("folder", row.relPath),
                            },
                            {
                              id: "upload-here",
                              label: isZh ? "上传到此目录" : "Upload Here",
                              icon: (
                                <Upload
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ),
                              onSelect: () => onOpenUploadDialog(row.relPath),
                            },
                          ]
                        : []),
                      {
                        id: "pin",
                        label: row.entry.pinned
                          ? isZh
                            ? "取消置顶"
                            : "Unpin"
                          : isZh
                            ? "置顶到快捷入口"
                            : "Pin to Quick Access",
                        icon: row.entry.pinned ? (
                          <PinOff
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <Pin
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => onTogglePin(row.entry),
                      },
                      {
                        id: "inline-rename",
                        label: isZh ? "重命名 (F2)" : "Rename (F2)",
                        icon: (
                          <Pencil
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => setRenamingPath(row.relPath),
                      },
                      {
                        id: "move",
                        label: isZh ? "移动到…" : "Move to…",
                        icon: (
                          <FolderInput
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => onOpenMoveDialog([row.relPath]),
                      },
                      ...(!row.isDir
                        ? [
                            ...(refineryEnabled
                              ? [
                                  {
                                    id: "reindex",
                                    label: isZh ? "重新解析索引" : "Reindex",
                                    icon: (
                                      <RefreshCw
                                        className="h-3.5 w-3.5"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    ),
                                    onSelect: () => void onBatchReindex([row.relPath]),
                                  },
                                ]
                              : []),
                            {
                              id: "download",
                              label: isZh ? "下载" : "Download",
                              icon: (
                                <Download
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ),
                              onSelect: () => onDownloadFile(row.entry),
                            },
                            {
                              id: "copy-uri",
                              label: isZh ? "复制 fdb:// 引用" : "Copy fdb:// URI",
                              icon: (
                                <Link2
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ),
                              onSelect: () => onCopyUri(row.relPath),
                            },
                            ...(projectsEnabled
                              ? [
                                  {
                                    id: "mount-project",
                                    label: isZh ? "挂载到项目" : "Mount to Project",
                                    icon: (
                                      <Briefcase
                                        className="h-3.5 w-3.5"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    ),
                                    onSelect: () => onMountToProject(row.entry),
                                  },
                                ]
                              : []),
                          ]
                        : []),
                      { type: "separator" },
                      {
                        id: "delete",
                        label: isZh ? "移入回收站" : "Move to Trash",
                        destructive: true,
                        icon: (
                          <Trash2
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => onDeleteSingle(row.entry),
                      },
                    ];

                    return (
                      <ToneContextMenu
                        key={row.rowKey}
                        items={contextItems}
                        mobileTitle={row.displayName}
                        locale={toneLocale}
                      >
                        <div
                          role="treeitem"
                          aria-level={row.depth + 1}
                          aria-posinset={row.posInSet}
                          aria-setsize={row.setSize}
                          aria-expanded={row.isDir ? row.isExpanded : undefined}
                          aria-selected={isSelected}
                          tabIndex={isFocused ? 0 : -1}
                          draggable={!isRenaming}
                          onDragStart={(e) => handleRowDragStart(e, row)}
                          onDragOver={(e) => {
                            const target = row.isDir ? row.relPath : row.parentPath;
                            handleFolderDragOver(e, target, row.isDir && !row.isExpanded);
                          }}
                          onDrop={(e) => {
                            const target = row.isDir ? row.relPath : row.parentPath;
                            handleFolderDrop(e, target);
                          }}
                          onClick={(e) => handleRowClick(e, row, globalIdx)}
                          onDoubleClick={() => {
                            if (!row.isDir) setRenamingPath(row.relPath);
                          }}
                          style={{ height: `${ROW_HEIGHT}px` }}
                          className={toneCn(
                            "group relative flex cursor-pointer select-none items-center gap-1.5 rounded-[var(--tone-radius-sm)] pr-2 text-[length:var(--tone-text-xs)] transition-colors duration-[var(--tone-dur-instant)]",
                            isSelected
                              ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                              : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                            isFocused && "ring-1 ring-inset ring-[var(--tone-accent)]/45",
                            isDropHighlight &&
                              "bg-[var(--tone-accent-soft)] ring-1 ring-inset ring-[var(--tone-accent)]",
                          )}
                        >
                          {/* Depth indent guides */}
                          <span
                            className="flex h-full shrink-0 items-center"
                            style={{ width: `${row.depth * 14 + 4}px` }}
                          >
                            {row.guideColumns.map((drawLine, gIdx) => (
                              <span
                                key={gIdx}
                                className={toneCn(
                                  "inline-block h-full w-[14px] shrink-0",
                                  drawLine && "border-l border-[var(--tone-border-subtle)]",
                                )}
                                style={{ marginLeft: gIdx === 0 ? "9px" : "0px" }}
                              />
                            ))}
                          </span>

                          {/* Expand/collapse chevron */}
                          {row.isDir ? (
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              tabIndex={-1}
                              aria-label={
                                row.isExpanded
                                  ? isZh
                                    ? "折叠"
                                    : "Collapse"
                                  : isZh
                                    ? "展开"
                                    : "Expand"
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                onToggleDir(row.relPath);
                              }}
                              className="h-5 w-4 shrink-0 p-0 text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
                            >
                              {isLoadingThisDir ? (
                                <RefreshCw
                                  className="h-3 w-3 motion-safe:animate-spin"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : row.isExpanded ? (
                                <ChevronDown
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : (
                                <ChevronRight
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              )}
                            </ToneButton>
                          ) : (
                            <span className="w-4 shrink-0" />
                          )}

                          {/* Tone Paper-Fold FileTypeIcon */}
                          <FileTypeIcon
                            fileName={row.entry.name}
                            mimeType={row.entry.mime_type}
                            isDir={row.isDir}
                            folderVariant={folderVariant}
                            status={fileStatus}
                            size="sm"
                          />

                          {/* Name or Inline Rename Input */}
                          {isRenaming ? (
                            <TreeInlineInput
                              initialName={row.entry.name}
                              isDir={row.isDir}
                              isZh={isZh}
                              onCommit={async (nextName) => {
                                await onRenameEntry(row.relPath, nextName);
                                setRenamingPath(null);
                              }}
                              onCancel={() => setRenamingPath(null)}
                            />
                          ) : (
                            <span
                              className={toneCn(
                                "min-w-0 flex-1 truncate",
                                isSelected ? "font-medium text-[var(--tone-ink)]" : "font-normal",
                              )}
                              title={row.relPath}
                            >
                              {row.displayName}
                            </span>
                          )}

                          {/* Drop hint or compact right-side metadata */}
                          {isDropHighlight && dragMode === "external" ? (
                            <span className="tone-pulse-calm shrink-0 rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-on-accent)]">
                              {isZh ? `上传至 ${row.entry.name}/` : `Upload to ${row.entry.name}/`}
                            </span>
                          ) : (
                            <div className="flex shrink-0 items-center gap-1.5">
                              {row.isDir && row.entry.has_error && (
                                <span
                                  className="h-1.5 w-1.5 rounded-full bg-[var(--tone-danger)]"
                                  title={isZh ? "子目录包含解析或同步异常" : "Contains error"}
                                />
                              )}
                              {row.isDir ? (
                                typeof (loadedChildren?.length ?? row.entry.child_count) ===
                                  "number" && (
                                  <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                                    {loadedChildren?.length ?? row.entry.child_count}
                                  </span>
                                )
                              ) : row.entry.size_bytes > 0 ? (
                                <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                                  {formatBytes(row.entry.size_bytes)}
                                </span>
                              ) : null}
                            </div>
                          )}
                        </div>
                      </ToneContextMenu>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Section 3: External Cloud Drives */}
      {cloudEnabled && (
        <div className="shrink-0 border-b border-[var(--tone-border-subtle)] px-2 py-1.5">
          <div className="flex items-center justify-between px-1.5 py-1">
            <ToneButton
              variant="ghost"
              size="xs"
              aria-expanded={sectionOpen.cloud}
              onClick={() =>
                setSectionOpen((s) => {
                  const nextOpen = !s.cloud;
                  if (nextOpen) onExpandCloudSection?.();
                  return { ...s, cloud: nextOpen };
                })
              }
              className="h-auto gap-1 px-0 py-0 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
            >
              {sectionOpen.cloud ? (
                <ChevronDown
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ) : (
                <ChevronRight
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
              {isZh ? "外部云盘" : "Cloud Drives"}
              {cloudStores.length > 0 && (
                <span className="tone-tabular ml-1 font-normal text-[var(--tone-ink-faint)]">
                  {cloudStores.length}
                </span>
              )}
            </ToneButton>
            <ToneTooltip content={isZh ? "管理云盘挂载" : "Manage Cloud Drives"}>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={() => onOpenCloudPanel()}
                aria-label={isZh ? "添加或管理云盘" : "Add or manage cloud drives"}
                className="h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </ToneTooltip>
          </div>

          <ToneCollapse open={sectionOpen.cloud}>
            <ToneScrollArea maxHeight="7rem" className="mt-0.5" viewportClassName="space-y-0.5">
              {cloudStores.length === 0 ? (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => onOpenCloudPanel()}
                  className="h-7 w-full justify-start gap-2 px-2 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                >
                  <FileTypeIcon isDir folderVariant="cloud" size="sm" />
                  <span className="truncate">
                    {isZh ? "连接外部云盘…" : "Connect Cloud Drive…"}
                  </span>
                </ToneButton>
              ) : (
                cloudStores.map((store) => {
                  const isSelected = activePanel === "cloud";
                  const logoKey =
                    store.provider === "s3" &&
                    `${store.name} ${store.root_ref}`.toLowerCase().includes("r2")
                      ? "r2"
                      : store.provider === "feishu_drive"
                        ? "feishu"
                        : store.provider === "gdrive"
                          ? "google"
                          : store.provider === "onedrive" || store.provider === "sharepoint"
                            ? "azure"
                            : store.provider;
                  return (
                    <ToneButton
                      key={store.id}
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenCloudPanel(store.id)}
                      className={toneCn(
                        "h-7 w-full justify-start gap-2 px-2 text-left text-[length:var(--tone-text-xs)]",
                        isSelected
                          ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                          : "font-normal text-[var(--tone-ink-secondary)]",
                      )}
                    >
                      <EcosystemLogo tool={logoKey} name={store.name} size={14} variant="duotone" />
                      <span className="min-w-0 flex-1 truncate">{store.name}</span>
                      <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                        {store.provider}
                      </span>
                    </ToneButton>
                  );
                })
              )}
            </ToneScrollArea>
          </ToneCollapse>
        </div>
      )}

      {/* Section 4: Git Knowledge Bases */}
      {gitEnabled && (
        <div className="shrink-0 border-b border-[var(--tone-border-subtle)] px-2 py-1.5">
          <div className="flex items-center justify-between px-1.5 py-1">
            <ToneButton
              variant="ghost"
              size="xs"
              aria-expanded={sectionOpen.git}
              onClick={() =>
                setSectionOpen((s) => {
                  const nextOpen = !s.git;
                  if (nextOpen) onExpandGitSection?.();
                  return { ...s, git: nextOpen };
                })
              }
              className="h-auto gap-1 px-0 py-0 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
            >
              {sectionOpen.git ? (
                <ChevronDown
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ) : (
                <ChevronRight
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
              {isZh ? "Git 知识库" : "Git Knowledge"}
              {gitRepos.length > 0 && (
                <span className="tone-tabular ml-1 font-normal text-[var(--tone-ink-faint)]">
                  {gitRepos.length}
                </span>
              )}
            </ToneButton>
            <ToneTooltip content={isZh ? "绑定或管理 Git 仓库" : "Bind or manage Git repos"}>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={() => onOpenGitPanel()}
                aria-label={isZh ? "绑定或管理 Git 仓库" : "Bind or manage Git repos"}
                className="h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </ToneTooltip>
          </div>

          <ToneCollapse open={sectionOpen.git}>
            <ToneScrollArea maxHeight="10rem" className="mt-0.5" viewportClassName="space-y-0.5">
              {gitRepos.length === 0 ? (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => onOpenGitPanel()}
                  className="h-7 w-full justify-start gap-2 px-2 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                >
                  <FileTypeIcon isDir folderVariant="git" size="sm" />
                  <span className="truncate">
                    {isZh ? "绑定 Git 代码库…" : "Bind Git Repository…"}
                  </span>
                </ToneButton>
              ) : (
                gitRepos.map((repo) => {
                  const rootKey = `${repo.id}:`;
                  const isExpanded = expandedGitKeys.has(rootKey);
                  const isLoading = loadingGitKeys.has(rootKey);
                  const isSelected = activePanel === "git";
                  return (
                    <div key={repo.id}>
                      <div
                        className={toneCn(
                          "flex h-7 items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 text-[length:var(--tone-text-xs)] transition-colors duration-[var(--tone-dur-instant)]",
                          isSelected
                            ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                        )}
                      >
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => toggleGitExpand(repo, "")}
                          aria-label={
                            isExpanded
                              ? isZh
                                ? "折叠仓库"
                                : "Collapse"
                              : isZh
                                ? "展开仓库"
                                : "Expand"
                          }
                          className="h-5 w-4 shrink-0 p-0 text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
                        >
                          {isLoading ? (
                            <RefreshCw
                              className="h-3 w-3 motion-safe:animate-spin"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          ) : isExpanded ? (
                            <ChevronDown
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          ) : (
                            <ChevronRight
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          )}
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="xs"
                          onClick={() => onOpenGitPanel(repo.id)}
                          className="h-full min-w-0 flex-1 justify-start gap-1.5 px-0 text-left font-normal hover:bg-transparent"
                        >
                          <EcosystemLogo
                            tool={
                              `${repo.provider} ${repo.remote_url}`.toLowerCase().includes("gitlab")
                                ? "gitlab"
                                : `${repo.provider} ${repo.remote_url}`
                                      .toLowerCase()
                                      .includes("gitea")
                                  ? "gitea"
                                  : repo.provider === "github" ||
                                      repo.remote_url.toLowerCase().includes("github")
                                    ? "github"
                                    : "gitea"
                            }
                            name={repo.provider || repo.name}
                            size={14}
                            variant="duotone"
                          />
                          <span className="min-w-0 flex-1 truncate">{repo.name}</span>
                          {repo.default_ref && (
                            <span className="shrink-0 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                              {repo.default_ref}
                            </span>
                          )}
                        </ToneButton>
                      </div>
                      {isExpanded && (
                        <GitSubtree
                          repo={repo}
                          dirPath=""
                          depth={1}
                          expandedGitKeys={expandedGitKeys}
                          gitTreeByKey={gitTreeByKey}
                          loadingGitKeys={loadingGitKeys}
                          activeGitKey={activeGitKey}
                          onToggleFolder={toggleGitExpand}
                          onOpenBlob={onOpenGitBlob}
                        />
                      )}
                    </div>
                  );
                })
              )}
            </ToneScrollArea>
          </ToneCollapse>
        </div>
      )}

      {/* Multi-select Floating Batch Action Bar */}
      {selectedPaths.size > 0 && (
        <div className="pointer-events-none absolute inset-x-2 bottom-11 z-20 flex justify-center">
          <div className="pointer-events-auto">
            <ToneFloatingBar
              open={selectedPaths.size > 0}
              count={selectedPaths.size}
              label={isZh ? "项已选" : "selected"}
              onClear={() => setSelectedPaths(new Set())}
              locale={toneLocale}
            >
              <ToneButton
                variant="secondary"
                size="xs"
                disabled={batchBusy}
                onClick={() => onOpenMoveDialog(Array.from(selectedPaths))}
              >
                <FolderInput
                  className="h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "移动" : "Move"}
              </ToneButton>
              {refineryEnabled && (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={batchBusy}
                  onClick={() => void handleBatchReindexAction()}
                >
                  <RefreshCw
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {isZh ? "重解析" : "Reindex"}
                </ToneButton>
              )}
              <ToneButton
                variant="destructive"
                size="xs"
                loading={batchBusy}
                onClick={() => void handleBatchTrashAction()}
              >
                <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {isZh ? "删除" : "Trash"}
              </ToneButton>
            </ToneFloatingBar>
          </div>
        </div>
      )}

      {/* Bottom Pinned Footer: Trash Trigger + Quota Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
        <ToneButton
          variant="ghost"
          size="xs"
          onClick={onOpenTrash}
          className="h-6 gap-1.5 px-1.5 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
        >
          <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{isZh ? "回收站" : "Trash"}</span>
          {quota.trash_count > 0 && (
            <span className="tone-tabular rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1 font-medium text-[var(--tone-ink-secondary)]">
              {quota.trash_count}
            </span>
          )}
        </ToneButton>

        <div className="flex min-w-0 items-center gap-2">
          {quota.limit_bytes > 0 ? (
            <>
              <div
                className="h-1.5 w-14 overflow-hidden rounded-full bg-[var(--tone-bg-subtle)]"
                aria-hidden="true"
              >
                <div
                  className={toneCn(
                    "h-full rounded-full",
                    quotaPercent >= 90
                      ? "bg-[var(--tone-danger)]"
                      : quotaPercent >= 75
                        ? "bg-[var(--tone-warning)]"
                        : "bg-[var(--tone-accent)]",
                  )}
                  style={{ width: `${quotaPercent}%` }}
                />
              </div>
              <span className="tone-tabular shrink-0">
                {formatBytes(quota.used_bytes)} / {formatBytes(quota.limit_bytes)}
              </span>
            </>
          ) : quota.used_bytes > 0 ? (
            <span className="tone-tabular shrink-0">{formatBytes(quota.used_bytes)}</span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
