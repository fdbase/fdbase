import { ChevronDown, ChevronRight, FoldVertical, PlugZap } from "lucide-react";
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

import { ToneButton } from "@/components/ui/button";
import type { ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  SearchRadarIllustration,
  SpacesVaultIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import type { GitTreeEntry, KBQuota, KBTreeEntry } from "@/lib/api-kb";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { useShellCapabilities, useVisibleShellSlots } from "@/shell/plugin-registry";
import type { SpaceFileBadgePayload } from "@/shell/slot-helpers";
import type { AssetStoreItem, GitRepository } from "@/types";
import { type FlattenedTreeRow, type TreeSortBy, flattenVisibleTree } from "./kb-tree-utils";
import {
  type DragMode,
  canDropInternalPaths,
  computeRangeSelection,
  computeToggleSelection,
  deriveEffectivePinnedEntries,
  findTypeaheadMatchIndex,
  resolveActiveTargetDir,
  resolveTreeKeyboardNavigation,
} from "./spaces-tree-helpers";
import { SpacesTreeRow } from "./SpacesTreeRow";
import {
  SpacesTreeBatchBar,
  SpacesTreeCloudSection,
  SpacesTreeFooter,
  SpacesTreeGitSection,
  SpacesTreePinnedSection,
  SpacesTreeToolbar,
} from "./SpacesTreeSections";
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
  activeFolderPath?: string | null;
  activeGitKey: string | null;
  activePanel: "preview" | "git" | "cloud" | "connectors";
  gitRepos: GitRepository[];
  gitTreeByKey: Record<string, GitTreeEntry[]>;
  loadingGitKeys: ReadonlySet<string>;
  cloudStores: AssetStoreItem[];
  isInitialLoading: boolean;
  onToggleDir: (relPath: string) => void;
  onExpandDir: (relPath: string) => void;
  onSelectFolder?: (relPath: string, opts?: { expand?: boolean }) => void;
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
  onOpenConnectorsPanel?: () => void;
  onExpandCloudSection?: () => void;
  onExpandGitSection?: () => void;
  onToggleGitFolder: (repo: GitRepository, dirPath: string) => void;
  onOpenGitBlob: (repo: GitRepository, filePath: string) => void;
}

export function SpacesTree({
  spaceSlug,
  childrenByParent,
  loadingDirs,
  expandedPaths,
  pinnedEntries,
  quota,
  sortBy,
  compactFolders,
  activeFilePath,
  activeFolderPath,
  activeGitKey,
  activePanel,
  gitRepos,
  gitTreeByKey,
  loadingGitKeys,
  cloudStores,
  isInitialLoading,
  onToggleDir,
  onExpandDir,
  onSelectFolder,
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
  onOpenConnectorsPanel,
  onExpandCloudSection,
  onExpandGitSection,
  onToggleGitFolder,
  onOpenGitBlob,
}: SpacesTreeProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const topicHomeLabel = t("kbLiving.topicHome");
  const { refineryEnabled, isExtensionEnabled } = useShellCapabilities();
  const fileBadgeSlots = useVisibleShellSlots<SpaceFileBadgePayload>("space.fileBadge");
  const gitEnabled = isExtensionEnabled("mod-git-kb", ["ext-git-kb", "ext-git", "git-kb", "gitkb"]);
  const cloudEnabled = isExtensionEnabled("mod-cloud-assets", [
    "ext-cloud-assets",
    "cloud-assets",
    "cloudassets",
  ]);
  const projectsEnabled = isExtensionEnabled("mod-projects", ["ext-projects", "projects"]);
  const connectorsEnabled = isExtensionEnabled("kb-connectors", [
    "ext-kb-connectors",
    "kbconnectors",
  ]);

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

  const effectivePinned = useMemo(
    () => deriveEffectivePinnedEntries(childrenByParent[""] ?? [], pinnedEntries),
    [childrenByParent, pinnedEntries],
  );

  const flattenedRows = useMemo(
    () =>
      flattenVisibleTree({
        childrenByParent,
        expandedPaths,
        sortBy,
        compactFolders,
        filterQuery,
        topicHomeLabel,
      }),
    [childrenByParent, compactFolders, expandedPaths, filterQuery, sortBy, topicHomeLabel],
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

  const isInternalDropAllowed = useCallback(
    (targetDir: string) => canDropInternalPaths(internalDraggedRef.current, targetDir),
    [],
  );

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

  const handleRowClick = (e: MouseEvent, row: FlattenedTreeRow<KBTreeEntry>, index: number) => {
    if (renamingPath === row.relPath) return;
    setFocusedPath(row.relPath);

    if (e.shiftKey && lastClickedIndexRef.current !== null) {
      setSelectedPaths(
        computeRangeSelection(flattenedRows, lastClickedIndexRef.current, index, selectedPaths),
      );
      return;
    }

    if (e.metaKey || e.ctrlKey) {
      setSelectedPaths(computeToggleSelection(row.relPath, selectedPaths));
      lastClickedIndexRef.current = index;
      return;
    }

    if (selectedPaths.size > 0) {
      setSelectedPaths(new Set());
    }
    lastClickedIndexRef.current = index;
    if (row.isDir) {
      onToggleDir(row.relPath);
      onSelectFolder?.(row.relPath, { expand: false });
    } else {
      onOpenFile(row.entry);
    }
  };

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (renamingPath || flattenedRows.length === 0) return;

    const action = resolveTreeKeyboardNavigation({
      key: e.key,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      rows: flattenedRows,
      focusedPath,
      selectedCount: selectedPaths.size,
    });

    if (action.type === "none") return;

    if (action.type === "typeahead") {
      typeaheadBufRef.current += action.char;
      if (typeaheadTimerRef.current !== null) window.clearTimeout(typeaheadTimerRef.current);
      typeaheadTimerRef.current = window.setTimeout(() => {
        typeaheadBufRef.current = "";
      }, TYPEAHEAD_RESET_MS);
      const matchIdx = findTypeaheadMatchIndex(flattenedRows, typeaheadBufRef.current);
      if (matchIdx >= 0) {
        setFocusedPath(flattenedRows[matchIdx].relPath);
        virtual.scrollToIndex(matchIdx, "nearest");
      }
      return;
    }

    e.preventDefault();
    switch (action.type) {
      case "select-all":
        setSelectedPaths(new Set(flattenedRows.map((r) => r.relPath)));
        break;
      case "clear-selection":
        setSelectedPaths(new Set());
        break;
      case "focus":
        setFocusedPath(action.relPath);
        virtual.scrollToIndex(action.index, action.align);
        break;
      case "expand-dir":
        onExpandDir(action.relPath);
        break;
      case "toggle-dir":
        onToggleDir(action.relPath);
        break;
      case "open-file": {
        const target = flattenedRows[action.index];
        if (target) onOpenFile(target.entry);
        break;
      }
      case "start-rename":
        setRenamingPath(action.relPath);
        break;
      case "batch-trash":
        void handleBatchTrashAction();
        break;
      case "delete-single": {
        const target = flattenedRows[action.index];
        if (target) onDeleteSingle(target.entry);
        break;
      }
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

  const activeTargetDir = useMemo(
    () => resolveActiveTargetDir(flattenedRows, focusedPath),
    [flattenedRows, focusedPath],
  );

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

  return (
    <div
      className="relative flex h-full min-h-[360px] min-w-0 max-w-full flex-col bg-[var(--tone-bg-surface)]"
      onDragEnd={resetDragState}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        if (dragMode === "external") resetDragState();
      }}
    >
      <SpacesTreeToolbar
        filterQuery={filterQuery}
        isZh={isZh}
        toneLocale={toneLocale}
        activeTargetDir={activeTargetDir}
        sortMenuItems={sortMenuItems}
        onFilterChange={setFilterQuery}
        onCreateInDir={onCreateInDir}
        onOpenUploadDialog={onOpenUploadDialog}
        onRefresh={onRefresh}
      />

      <SpacesTreePinnedSection
        entries={effectivePinned}
        open={sectionOpen.pinned}
        isZh={isZh}
        topicHomeLabel={topicHomeLabel}
        refineryEnabled={refineryEnabled}
        activePanel={activePanel}
        activeFilePath={activeFilePath}
        onToggleOpen={() => setSectionOpen((s) => ({ ...s, pinned: !s.pinned }))}
        onOpenPinned={onOpenPinned}
        onTogglePin={onTogglePin}
      />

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
                        (activeFilePath === row.relPath ||
                          (!activeFilePath && row.isDir && activeFolderPath === row.relPath)));
                    return (
                      <SpacesTreeRow
                        key={row.rowKey}
                        spaceSlug={spaceSlug}
                        fileBadgeSlots={fileBadgeSlots}
                        row={row}
                        globalIdx={globalIdx}
                        rowHeight={ROW_HEIGHT}
                        toneLocale={toneLocale}
                        isZh={isZh}
                        refineryEnabled={refineryEnabled}
                        projectsEnabled={projectsEnabled}
                        isSelected={isSelected}
                        isFocused={focusedPath === row.relPath}
                        isLoadingThisDir={row.isDir && loadingDirs.has(row.relPath)}
                        isRenaming={renamingPath === row.relPath}
                        isDropHighlight={
                          dragMode !== "idle" && row.isDir && dropTargetDir === row.relPath
                        }
                        dragMode={dragMode}
                        loadedChildren={childrenByParent[row.relPath]}
                        onToggleDir={onToggleDir}
                        onOpenFile={onOpenFile}
                        onTogglePin={onTogglePin}
                        onStartRename={setRenamingPath}
                        onCommitRename={async (relPath, nextName) => {
                          await onRenameEntry(relPath, nextName);
                          setRenamingPath(null);
                        }}
                        onCancelRename={() => setRenamingPath(null)}
                        onOpenMoveDialog={onOpenMoveDialog}
                        onBatchReindex={onBatchReindex}
                        onDeleteSingle={onDeleteSingle}
                        onDownloadFile={onDownloadFile}
                        onCopyUri={onCopyUri}
                        onMountToProject={onMountToProject}
                        onCreateInDir={onCreateInDir}
                        onOpenUploadDialog={onOpenUploadDialog}
                        onRowClick={handleRowClick}
                        onRowDragStart={handleRowDragStart}
                        onFolderDragOver={handleFolderDragOver}
                        onFolderDrop={handleFolderDrop}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {cloudEnabled && (
        <SpacesTreeCloudSection
          open={sectionOpen.cloud}
          isZh={isZh}
          activePanel={activePanel}
          cloudStores={cloudStores}
          onToggleOpen={() =>
            setSectionOpen((s) => {
              const nextOpen = !s.cloud;
              if (nextOpen) onExpandCloudSection?.();
              return { ...s, cloud: nextOpen };
            })
          }
          onOpenCloudPanel={onOpenCloudPanel}
        />
      )}

      {gitEnabled && (
        <SpacesTreeGitSection
          open={sectionOpen.git}
          isZh={isZh}
          activePanel={activePanel}
          gitRepos={gitRepos}
          expandedGitKeys={expandedGitKeys}
          gitTreeByKey={gitTreeByKey}
          loadingGitKeys={loadingGitKeys}
          activeGitKey={activeGitKey}
          onToggleOpen={() =>
            setSectionOpen((s) => {
              const nextOpen = !s.git;
              if (nextOpen) onExpandGitSection?.();
              return { ...s, git: nextOpen };
            })
          }
          onOpenGitPanel={onOpenGitPanel}
          onToggleGitExpand={toggleGitExpand}
          onOpenGitBlob={onOpenGitBlob}
        />
      )}

      {connectorsEnabled && onOpenConnectorsPanel && (
        <div className="border-t border-[var(--tone-border)] px-2 py-1.5">
          <ToneButton
            variant={activePanel === "connectors" ? "secondary" : "ghost"}
            size="xs"
            className="w-full justify-start gap-2 text-[length:var(--tone-text-xs)]"
            onClick={onOpenConnectorsPanel}
          >
            <PlugZap
              className="h-3.5 w-3.5 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="truncate">{isZh ? "外部知识库连接器" : "External KB Connectors"}</span>
          </ToneButton>
        </div>
      )}

      <SpacesTreeBatchBar
        selectedCount={selectedPaths.size}
        batchBusy={batchBusy}
        refineryEnabled={refineryEnabled}
        isZh={isZh}
        toneLocale={toneLocale}
        onClear={() => setSelectedPaths(new Set())}
        onMove={() => onOpenMoveDialog(Array.from(selectedPaths))}
        onReindex={() => void handleBatchReindexAction()}
        onTrash={() => void handleBatchTrashAction()}
      />

      <SpacesTreeFooter quota={quota} isZh={isZh} onOpenTrash={onOpenTrash} />
    </div>
  );
}
