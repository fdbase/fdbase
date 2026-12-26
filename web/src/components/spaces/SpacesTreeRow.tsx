import {
  Blocks,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FilePlus2,
  FolderInput,
  FolderPlus,
  Link2,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { type DragEvent, type MouseEvent, useEffect, useRef, useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneContextMenu } from "@/components/ui/context-menu";
import type { ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import type { KBTreeEntry } from "@/lib/api-kb";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type { FdbNavigateHandler } from "@/lib/navigation";
import {
  type ShellSlotEntry,
  shellPluginRegistry,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";
import {
  type SlotBadgeTone,
  type SpaceFileActionPayload,
  type SpaceFileBadgePayload,
  resolveDeclarativeFileActions,
  resolveDeclarativeFileBadge,
} from "@/shell/slot-helpers";
import {
  type FlattenedTreeRow,
  getRenameSelectionEnd,
  resolveEntryFileStatus,
  resolveEntryFolderVariant,
  validateEntryName,
} from "./kb-tree-utils";
import { formatBytes } from "./space-utils";
import type { DragMode } from "./spaces-tree-helpers";

interface TreeInlineInputProps {
  initialName: string;
  isDir: boolean;
  isZh: boolean;
  onCommit: (nextName: string) => Promise<void>;
  onCancel: () => void;
}

export function TreeInlineInput({
  initialName,
  isDir,
  isZh,
  onCommit,
  onCancel,
}: TreeInlineInputProps) {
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

const FILE_BADGE_TONE_CLASS: Readonly<Record<SlotBadgeTone, string>> = Object.freeze({
  neutral:
    "border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] text-[var(--tone-ink-secondary)]",
  accent:
    "border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] text-[var(--tone-accent-ink)]",
  info: "border-[var(--tone-info-border)] bg-[var(--tone-info-soft)] text-[var(--tone-info-ink)]",
  success:
    "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]",
  warning:
    "border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-[var(--tone-warning-ink)]",
  destructive:
    "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]",
  ai: "border-[var(--tone-ai-border)] bg-[var(--tone-ai-soft)] text-[var(--tone-ai-ink)]",
});

export interface SpacesTreeRowProps {
  spaceSlug?: string;
  fileBadgeSlots?: ReadonlyArray<ShellSlotEntry<SpaceFileBadgePayload>>;
  fileActionSlots?: ReadonlyArray<ShellSlotEntry<SpaceFileActionPayload>>;
  onNavigateUri?: FdbNavigateHandler;
  row: FlattenedTreeRow<KBTreeEntry>;
  globalIdx: number;
  rowHeight: number;
  toneLocale: "zh" | "en";
  isZh: boolean;
  refineryEnabled: boolean;
  isSelected: boolean;
  isFocused: boolean;
  isLoadingThisDir: boolean;
  isRenaming: boolean;
  isDropHighlight: boolean;
  dragMode: DragMode;
  loadedChildren?: KBTreeEntry[];
  onToggleDir: (relPath: string) => void;
  onOpenFile: (entry: KBTreeEntry) => void;
  onTogglePin: (entry: KBTreeEntry) => void;
  onStartRename: (relPath: string) => void;
  onCommitRename: (relPath: string, nextName: string) => Promise<void>;
  onCancelRename: () => void;
  onOpenMoveDialog: (paths: string[]) => void;
  onBatchReindex: (paths: string[]) => Promise<void>;
  onDeleteSingle: (entry: KBTreeEntry) => void;
  onDownloadFile: (entry: KBTreeEntry) => void;
  onCopyUri: (relPath: string) => void;
  onCreateInDir: (mode: "file" | "folder", targetDir: string) => void;
  onOpenUploadDialog: (targetDir: string) => void;
  onRowClick: (e: MouseEvent, row: FlattenedTreeRow<KBTreeEntry>, index: number) => void;
  onRowDragStart: (e: DragEvent, row: FlattenedTreeRow<KBTreeEntry>) => void;
  onFolderDragOver: (e: DragEvent, targetDir: string, isClosedFolder: boolean) => void;
  onFolderDrop: (e: DragEvent, targetDir: string) => void;
}

function SpacesTreeRowWithRegistrySlots(props: SpacesTreeRowProps) {
  const registryFileBadgeSlots = useVisibleShellSlots<SpaceFileBadgePayload>("space.fileBadge");
  const registryFileActionSlots = useVisibleShellSlots<SpaceFileActionPayload>("space.fileAction");
  return (
    <SpacesTreeRowInner
      {...props}
      activeFileBadgeSlots={props.fileBadgeSlots ?? registryFileBadgeSlots}
      activeFileActionSlots={props.fileActionSlots ?? registryFileActionSlots}
    />
  );
}

export function SpacesTreeRow(props: SpacesTreeRowProps) {
  if (props.fileBadgeSlots !== undefined && props.fileActionSlots !== undefined) {
    return (
      <SpacesTreeRowInner
        {...props}
        activeFileBadgeSlots={props.fileBadgeSlots}
        activeFileActionSlots={props.fileActionSlots}
      />
    );
  }
  return <SpacesTreeRowWithRegistrySlots {...props} />;
}

interface SpacesTreeRowInnerProps extends SpacesTreeRowProps {
  activeFileBadgeSlots: ReadonlyArray<ShellSlotEntry<SpaceFileBadgePayload>>;
  activeFileActionSlots: ReadonlyArray<ShellSlotEntry<SpaceFileActionPayload>>;
}

function SpacesTreeRowInner({
  spaceSlug,
  activeFileBadgeSlots,
  activeFileActionSlots,
  onNavigateUri,
  row,
  globalIdx,
  rowHeight,
  toneLocale,
  isZh,
  refineryEnabled,
  isSelected,
  isFocused,
  isLoadingThisDir,
  isRenaming,
  isDropHighlight,
  dragMode,
  loadedChildren,
  onToggleDir,
  onOpenFile,
  onTogglePin,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onOpenMoveDialog,
  onBatchReindex,
  onDeleteSingle,
  onDownloadFile,
  onCopyUri,
  onCreateInDir,
  onOpenUploadDialog,
  onRowClick,
  onRowDragStart,
  onFolderDragOver,
  onFolderDrop,
}: SpacesTreeRowInnerProps) {
  const folderVariant = row.isDir
    ? resolveEntryFolderVariant(row.entry, row.isExpanded, loadedChildren?.length)
    : undefined;
  const fileStatus = row.isDir
    ? null
    : resolveEntryFileStatus(row.entry, { includeRefinery: refineryEnabled });
  const fileBadgePayload: SpaceFileBadgePayload = {
    spaceSlug,
    entry: row.entry,
    relPath: row.relPath,
    isDir: row.isDir,
  };
  const resolvedPluginFileActions =
    activeFileActionSlots.length > 0
      ? resolveDeclarativeFileActions(
          activeFileActionSlots,
          {
            ...fileBadgePayload,
            onNavigateUri,
            openResourceDrawer: (uri, title, initialSlotId) => {
              shellPluginRegistry.openResourceDrawer({
                uri,
                spaceSlug: spaceSlug || "default",
                title,
                initialSlotId,
                onNavigateUri,
              });
            },
          },
          isZh,
        )
      : [];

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
        <ExternalLink className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
        <PinOff className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      ) : (
        <Pin className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      ),
      onSelect: () => onTogglePin(row.entry),
    },
    {
      id: "inline-rename",
      label: isZh ? "重命名 (F2)" : "Rename (F2)",
      icon: <Pencil className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      onSelect: () => onStartRename(row.relPath),
    },
    {
      id: "move",
      label: isZh ? "移动到…" : "Move to…",
      icon: (
        <FolderInput className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
            label: isZh ? "复制文档链接" : "Copy Document Link",
            icon: (
              <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
            onSelect: () => onCopyUri(row.relPath),
          },
        ]
      : []),
    ...(resolvedPluginFileActions.length > 0
      ? [
          { type: "separator" as const, id: "plugin-file-actions-sep" },
          ...resolvedPluginFileActions.map((act) => ({
            id: act.id,
            label: act.label,
            destructive: act.destructive,
            icon: (
              <Blocks className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
            onSelect: act.run,
          })),
        ]
      : []),
    { type: "separator" },
    {
      id: "delete",
      label: isZh ? "移入回收站" : "Move to Trash",
      destructive: true,
      icon: <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      onSelect: () => onDeleteSingle(row.entry),
    },
  ];

  return (
    <ToneContextMenu items={contextItems} mobileTitle={row.displayName} locale={toneLocale}>
      <div
        role="treeitem"
        data-file-action-count={
          resolvedPluginFileActions.length > 0 ? resolvedPluginFileActions.length : undefined
        }
        aria-level={row.depth + 1}
        aria-posinset={row.posInSet}
        aria-setsize={row.setSize}
        aria-expanded={row.isDir ? row.isExpanded : undefined}
        aria-selected={isSelected}
        tabIndex={isFocused ? 0 : -1}
        draggable={!isRenaming}
        onDragStart={(e) => onRowDragStart(e, row)}
        onDragOver={(e) => {
          const target = row.isDir ? row.relPath : row.parentPath;
          onFolderDragOver(e, target, row.isDir && !row.isExpanded);
        }}
        onDrop={(e) => {
          const target = row.isDir ? row.relPath : row.parentPath;
          onFolderDrop(e, target);
        }}
        onClick={(e) => onRowClick(e, row, globalIdx)}
        onDoubleClick={() => {
          if (!row.isDir) onStartRename(row.relPath);
        }}
        style={{ height: `${rowHeight}px` }}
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

        {row.isDir ? (
          <ToneButton
            variant="ghost"
            size="icon-sm"
            tabIndex={-1}
            aria-label={row.isExpanded ? (isZh ? "折叠" : "Collapse") : isZh ? "展开" : "Expand"}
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

        <FileTypeIcon
          fileName={row.entry.name}
          mimeType={row.entry.mime_type}
          isDir={row.isDir}
          folderVariant={folderVariant}
          status={fileStatus}
          size="sm"
        />

        {isRenaming ? (
          <TreeInlineInput
            initialName={row.entry.name}
            isDir={row.isDir}
            isZh={isZh}
            onCommit={async (nextName) => {
              await onCommitRename(row.relPath, nextName);
            }}
            onCancel={onCancelRename}
          />
        ) : (
          <span
            className={toneCn(
              "min-w-0 flex-1 truncate",
              isSelected ? "font-medium text-[var(--tone-ink)]" : "font-normal",
            )}
            title={row.displayName}
          >
            {row.displayName}
          </span>
        )}

        {isDropHighlight && dragMode === "external" ? (
          <span className="tone-pulse-calm shrink-0 rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-on-accent)]">
            {isZh ? `上传至 ${row.entry.name}/` : `Upload to ${row.entry.name}/`}
          </span>
        ) : (
          <div className="flex shrink-0 items-center gap-1.5">
            {activeFileBadgeSlots.length > 0
              ? activeFileBadgeSlots.map((slot) => {
                  if (typeof slot.render === "function") {
                    const customBadge = slot.render(fileBadgePayload);
                    if (!customBadge) return null;
                    return (
                      <span
                        key={slot.id}
                        data-shell-slot="space.fileBadge"
                        data-slot-id={slot.id}
                        className="shrink-0"
                      >
                        {customBadge}
                      </span>
                    );
                  }
                  const badge = resolveDeclarativeFileBadge(slot, fileBadgePayload, isZh);
                  if (!badge) return null;
                  return (
                    <span
                      key={slot.id}
                      data-shell-slot="space.fileBadge"
                      data-slot-id={slot.id}
                      title={badge.tooltip}
                      className={toneCn(
                        "inline-flex shrink-0 items-center rounded-[var(--tone-radius-sm)] border px-1.5 py-0.5 text-[length:var(--tone-text-xs)] leading-none font-medium",
                        FILE_BADGE_TONE_CLASS[badge.tone],
                      )}
                    >
                      {badge.label}
                    </span>
                  );
                })
              : null}
            {row.isDir && row.entry.has_error && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-[var(--tone-danger)]"
                title={isZh ? "子目录包含解析或同步异常" : "Contains error"}
              />
            )}
            {row.isDir ? (
              typeof (loadedChildren?.length ?? row.entry.child_count) === "number" && (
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
}
