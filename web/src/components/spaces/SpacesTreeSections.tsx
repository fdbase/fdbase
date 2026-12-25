import {
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FolderInput,
  FolderPlus,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";

import { EcosystemLogo } from "@/components/ProviderLogo";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTooltip } from "@/components/ui/tooltip";
import type { GitTreeEntry, KBQuota, KBTreeEntry } from "@/lib/api-kb";
import { toneCn } from "@/lib/tone-cn";
import type { AssetStoreItem, GitRepository } from "@/types";
import { formatFriendlyEntryName, resolveEntryFileStatus } from "./kb-tree-utils";
import { formatBytes } from "./space-utils";
import type { RightPanelMode } from "./spaces-view-helpers";
import {
  computeQuotaUsage,
  resolveCloudProviderLogoKey,
  resolveGitProviderLogoKey,
  sortGitTreeEntries,
} from "./spaces-tree-helpers";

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

  const sorted = sortGitTreeEntries(items);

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

export interface SpacesTreeToolbarProps {
  filterQuery: string;
  isZh: boolean;
  toneLocale: "zh" | "en";
  activeTargetDir: string;
  sortMenuItems: ReadonlyArray<ToneDropdownMenuItem>;
  onFilterChange: (next: string) => void;
  onCreateInDir: (mode: "file" | "folder", targetDir: string) => void;
  onOpenUploadDialog: (targetDir: string) => void;
  onRefresh: () => void;
}

export function SpacesTreeToolbar({
  filterQuery,
  isZh,
  toneLocale,
  activeTargetDir,
  sortMenuItems,
  onFilterChange,
  onCreateInDir,
  onOpenUploadDialog,
  onRefresh,
}: SpacesTreeToolbarProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--tone-border)] px-2.5 py-2 sm:flex-nowrap">
      <ToneInputGroup size="sm" className="min-w-0 flex-1 basis-[160px]">
        <ToneInputGroupAddon align="inline-start">
          <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneInputGroupAddon>
        <ToneInput
          size="sm"
          value={filterQuery}
          onChange={(e) => onFilterChange(e.target.value)}
          placeholder={isZh ? "过滤目录与文件…" : "Filter files…"}
          aria-label={isZh ? "过滤目录与文件" : "Filter files"}
          className="sm:h-7 sm:text-[length:var(--tone-text-xs)]"
        />
        {filterQuery && (
          <ToneInputGroupAddon align="inline-end">
            <ToneButton
              variant="ghost"
              size="icon-sm"
              onClick={() => onFilterChange("")}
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
            <FilePlus2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </ToneTooltip>
      </div>
    </div>
  );
}

export interface SpacesTreePinnedSectionProps {
  entries: KBTreeEntry[];
  open: boolean;
  isZh: boolean;
  topicHomeLabel?: string;
  refineryEnabled: boolean;
  activePanel: RightPanelMode;
  activeFilePath: string | null;
  onToggleOpen: () => void;
  onOpenPinned: (entry: KBTreeEntry) => void;
  onTogglePin: (entry: KBTreeEntry) => void;
}

export function SpacesTreePinnedSection({
  entries,
  open,
  isZh,
  topicHomeLabel,
  refineryEnabled,
  activePanel,
  activeFilePath,
  onToggleOpen,
  onOpenPinned,
  onTogglePin,
}: SpacesTreePinnedSectionProps) {
  if (entries.length === 0) return null;
  return (
    <div className="shrink-0 border-b border-[var(--tone-border-subtle)] px-2 py-1.5">
      <ToneButton
        variant="ghost"
        size="xs"
        aria-expanded={open}
        onClick={onToggleOpen}
        className="h-auto w-full justify-between px-1.5 py-1 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
      >
        <span className="flex items-center gap-1">
          {open ? (
            <ChevronDown className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <ChevronRight className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          )}
          {isZh ? "快捷入口" : "Pinned"}
        </span>
        <span className="tone-tabular">{entries.length}</span>
      </ToneButton>
      <ToneCollapse open={open}>
        <ToneScrollArea maxHeight="8rem" className="mt-0.5" viewportClassName="space-y-0.5">
          {entries.map((item) => {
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
                  <span className="truncate">
                    {formatFriendlyEntryName(item.name, isDir, topicHomeLabel)}
                  </span>
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onTogglePin(item)}
                  aria-label={isZh ? "取消置顶" : "Unpin"}
                  className="tone-hover-reveal h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                >
                  <PinOff className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </div>
            );
          })}
        </ToneScrollArea>
      </ToneCollapse>
    </div>
  );
}

export interface SpacesTreeCloudSectionProps {
  open: boolean;
  isZh: boolean;
  activePanel: RightPanelMode;
  cloudStores: AssetStoreItem[];
  onToggleOpen: () => void;
  onOpenCloudPanel: (storeId?: string) => void;
}

export function SpacesTreeCloudSection({
  open,
  isZh,
  activePanel,
  cloudStores,
  onToggleOpen,
  onOpenCloudPanel,
}: SpacesTreeCloudSectionProps) {
  return (
    <div className="shrink-0 border-b border-[var(--tone-border-subtle)] px-2 py-1.5">
      <div className="flex items-center justify-between px-1.5 py-1">
        <ToneButton
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={onToggleOpen}
          className="h-auto gap-1 px-0 py-0 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
        >
          {open ? (
            <ChevronDown className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <ChevronRight className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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

      <ToneCollapse open={open}>
        <ToneScrollArea maxHeight="7rem" className="mt-0.5" viewportClassName="space-y-0.5">
          {cloudStores.length === 0 ? (
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => onOpenCloudPanel()}
              className="h-7 w-full justify-start gap-2 px-2 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <FileTypeIcon isDir folderVariant="cloud" size="sm" />
              <span className="truncate">{isZh ? "连接外部云盘…" : "Connect Cloud Drive…"}</span>
            </ToneButton>
          ) : (
            cloudStores.map((store) => {
              const isSelected = activePanel === "cloud";
              const logoKey = resolveCloudProviderLogoKey(store);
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
  );
}

export interface SpacesTreeGitSectionProps {
  open: boolean;
  isZh: boolean;
  activePanel: RightPanelMode;
  gitRepos: GitRepository[];
  expandedGitKeys: ReadonlySet<string>;
  gitTreeByKey: Record<string, GitTreeEntry[]>;
  loadingGitKeys: ReadonlySet<string>;
  activeGitKey: string | null;
  onToggleOpen: () => void;
  onOpenGitPanel: (repoId?: string) => void;
  onToggleGitExpand: (repo: GitRepository, dirPath: string) => void;
  onOpenGitBlob: (repo: GitRepository, filePath: string) => void;
}

export function SpacesTreeGitSection({
  open,
  isZh,
  activePanel,
  gitRepos,
  expandedGitKeys,
  gitTreeByKey,
  loadingGitKeys,
  activeGitKey,
  onToggleOpen,
  onOpenGitPanel,
  onToggleGitExpand,
  onOpenGitBlob,
}: SpacesTreeGitSectionProps) {
  return (
    <div
      data-slot="spaces-tree-git"
      className="shrink-0 border-b border-[var(--tone-border-subtle)] px-2 py-1.5"
    >
      <div className="flex items-center justify-between px-1.5 py-1">
        <ToneButton
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={onToggleOpen}
          className="h-auto gap-1 px-0 py-0 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
        >
          {open ? (
            <ChevronDown className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <ChevronRight className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          )}
          {isZh ? "外部同步来源" : "External Sync Sources"}
          {gitRepos.length > 0 && (
            <span className="tone-tabular ml-1 font-normal text-[var(--tone-ink-faint)]">
              {gitRepos.length}
            </span>
          )}
        </ToneButton>
        <ToneTooltip content={isZh ? "管理外部同步来源" : "Manage external sync sources"}>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            onClick={() => onOpenGitPanel()}
            aria-label={isZh ? "管理外部同步来源" : "Manage external sync sources"}
            className="h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </ToneTooltip>
      </div>

      <ToneCollapse open={open}>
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
                {isZh ? "连接外部同步来源…" : "Connect external sync source…"}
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
                      onClick={() => onToggleGitExpand(repo, "")}
                      aria-label={
                        isExpanded ? (isZh ? "折叠来源" : "Collapse") : isZh ? "展开来源" : "Expand"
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
                        tool={resolveGitProviderLogoKey(repo)}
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
                      onToggleFolder={onToggleGitExpand}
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
  );
}

export interface SpacesTreeBatchBarProps {
  selectedCount: number;
  batchBusy: boolean;
  refineryEnabled: boolean;
  isZh: boolean;
  toneLocale: "zh" | "en";
  onClear: () => void;
  onMove: () => void;
  onReindex: () => void;
  onTrash: () => void;
}

export function SpacesTreeBatchBar({
  selectedCount,
  batchBusy,
  refineryEnabled,
  isZh,
  toneLocale,
  onClear,
  onMove,
  onReindex,
  onTrash,
}: SpacesTreeBatchBarProps) {
  if (selectedCount <= 0) return null;
  return (
    <div className="pointer-events-none absolute inset-x-2 bottom-11 z-20 flex justify-center">
      <div className="pointer-events-auto">
        <ToneFloatingBar
          open={selectedCount > 0}
          count={selectedCount}
          label={isZh ? "项已选" : "selected"}
          onClear={onClear}
          locale={toneLocale}
        >
          <ToneButton variant="secondary" size="xs" disabled={batchBusy} onClick={onMove}>
            <FolderInput className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "移动" : "Move"}
          </ToneButton>
          {refineryEnabled && (
            <ToneButton variant="secondary" size="xs" loading={batchBusy} onClick={onReindex}>
              <RefreshCw className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {isZh ? "重解析" : "Reindex"}
            </ToneButton>
          )}
          <ToneButton variant="destructive" size="xs" loading={batchBusy} onClick={onTrash}>
            <Trash2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "删除" : "Trash"}
          </ToneButton>
        </ToneFloatingBar>
      </div>
    </div>
  );
}

export interface SpacesTreeFooterProps {
  quota: KBQuota;
  isZh: boolean;
  onOpenTrash: () => void;
}

export function SpacesTreeFooter({ quota, isZh, onOpenTrash }: SpacesTreeFooterProps) {
  const { percent: quotaPercent, tone } = computeQuotaUsage(quota);
  return (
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
                  tone === "danger"
                    ? "bg-[var(--tone-danger)]"
                    : tone === "warning"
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
  );
}
