import { isDescendantOrSamePath, type KBTreeNodeLike, type TreeSortBy } from "./kb-tree-utils.ts";
import { formatBytes, isSpreadsheetFile } from "./space-utils.ts";

export type RightPanelMode = "preview" | "git" | "cloud" | "connectors";

export interface PersistedTreePrefs {
  expanded: string[];
  sortBy: TreeSortBy;
  compactFolders: boolean;
}

export interface UploadProgressState {
  fileName: string;
  part: number;
  totalParts: number;
  percent: number;
}

export interface FileEntryLike {
  name: string;
  rel_path: string;
  is_dir: boolean;
  size_bytes: number;
  mime_type: string;
  updated_at: string;
}

export interface UploadChunkRange {
  partIndex: number;
  start: number;
  end: number;
  startPct: number;
  donePct: number;
}

export const DEFAULT_UPLOAD_PART_SIZE = 5 * 1024 * 1024;
export const SHEET_PAGE_LIMIT = 50;

export function storageKeyForSpace(slug: string): string {
  return `fdbase-kb-tree:${slug}`;
}

export function parsePersistedTreePrefs(raw: string | null | undefined): PersistedTreePrefs {
  if (!raw) {
    return { expanded: [], sortBy: "name", compactFolders: false };
  }
  try {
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

export function loadTreePrefs(slug: string): PersistedTreePrefs {
  if (typeof window === "undefined") {
    return { expanded: [], sortBy: "name", compactFolders: false };
  }
  try {
    return parsePersistedTreePrefs(window.localStorage.getItem(storageKeyForSpace(slug)));
  } catch {
    return { expanded: [], sortBy: "name", compactFolders: false };
  }
}

export function saveTreePrefs(slug: string, prefs: PersistedTreePrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKeyForSpace(slug), JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function entryToFileEntry(entry: KBTreeNodeLike): FileEntryLike {
  return {
    name: entry.name,
    rel_path: entry.rel_path,
    is_dir: entry.is_dir || entry.kind === "folder",
    size_bytes: entry.size_bytes,
    mime_type: entry.mime_type,
    updated_at: entry.updated_at,
  };
}

export function normalizeInitialPanel(initialTab?: string | null): RightPanelMode | null {
  if (initialTab === "git") return "git";
  if (initialTab === "cloud") return "cloud";
  if (initialTab === "connectors") return "connectors";
  if (initialTab === "files") return "preview";
  return null;
}

export function isProposalsInitialTab(initialTab?: string | null): boolean {
  return (initialTab ?? "").trim().toLowerCase() === "proposals";
}

export function resolveEffectiveRightPanel(
  rightPanel: RightPanelMode,
  caps: { gitEnabled: boolean; cloudEnabled: boolean; connectorsEnabled?: boolean },
): RightPanelMode {
  if (rightPanel === "git" && !caps.gitEnabled) return "preview";
  if (rightPanel === "cloud" && !caps.cloudEnabled) return "preview";
  if (rightPanel === "connectors" && caps.connectorsEnabled === false) return "preview";
  return rightPanel;
}

const MOBILE_DETAIL_TITLES_ZH = {
  git: "外部同步来源",
  cloud: "外部云盘",
  connectors: "外部知识库连接器",
  topicHome: "分类首页",
  spaceHome: "知识馆首页",
} as const;

const MOBILE_DETAIL_TITLES_EN = {
  git: "External Sync Sources",
  cloud: "Cloud Drives",
  connectors: "External KB Connectors",
  topicHome: "Topic Home",
  spaceHome: "Space Home",
} as const;

export function resolveMobileDetailTitle(opts: {
  rightPanel: RightPanelMode;
  activeFilePath: string | null;
  activeFolderPath?: string | null;
  activeGitKey: string | null;
  isZh: boolean;
}): string {
  const labels = opts.isZh ? MOBILE_DETAIL_TITLES_ZH : MOBILE_DETAIL_TITLES_EN;
  if (opts.rightPanel === "git") return labels.git;
  if (opts.rightPanel === "cloud") return labels.cloud;
  if (opts.rightPanel === "connectors") return labels.connectors;
  if (opts.activeFilePath) {
    const leaf = opts.activeFilePath.split("/").pop() || opts.activeFilePath;
    if (leaf.toLowerCase() === "readme.md") return labels.topicHome;
    return leaf;
  }
  if (opts.activeGitKey) {
    return opts.activeGitKey.split("/").pop() || opts.activeGitKey;
  }
  const cleanFolder = (opts.activeFolderPath ?? "").replace(/^\/+|\/+$/g, "");
  if (cleanFolder) {
    return cleanFolder.split("/").pop() || cleanFolder;
  }
  return labels.spaceHome;
}

export function extractActivePreviewRelPath(
  preview:
    | { kind: "text"; file: { rel_path: string } }
    | { kind: "git-blob" }
    | { kind: string; entry?: { rel_path: string } }
    | null,
): string | null {
  if (!preview || preview.kind === "git-blob") return null;
  if (preview.kind === "text" && "file" in preview && preview.file) {
    return preview.file.rel_path;
  }
  if ("entry" in preview && preview.entry) {
    return preview.entry.rel_path;
  }
  return null;
}

export function normalizeRelativePath(rawPath: string): string {
  return rawPath.replace(/^\/+|\/+$/g, "");
}

export function buildSyntheticFileInfo(rawRelPath: string): {
  normalized: string;
  parentDir: string;
  fileName: string;
  mimeType: string;
} | null {
  const normalized = rawRelPath.replace(/^\/+/, "");
  if (!normalized) return null;
  const slashIdx = normalized.lastIndexOf("/");
  const fileName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const parentDir = slashIdx > 0 ? normalized.slice(0, slashIdx) : "";
  const mimeType = isSpreadsheetFile(normalized)
    ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    : "";
  return { normalized, parentDir, fileName, mimeType };
}

export function buildCreateTargetPath(
  mode: "folder" | "file",
  createTargetDir: string,
  rawName: string,
): {
  trimmed: string;
  baseDir: string;
  finalPath: string;
  toastName: string;
  initialContent?: string;
} | null {
  const trimmed = rawName.trim().replace(/^\/+/, "");
  if (!trimmed) return null;
  const baseDir = normalizeRelativePath(createTargetDir);
  const fullPath = baseDir ? `${baseDir}/${trimmed}` : trimmed;
  if (mode === "folder") {
    return {
      trimmed,
      baseDir,
      finalPath: fullPath,
      toastName: trimmed,
    };
  }
  const finalPath = fullPath.includes(".") ? fullPath : `${fullPath}.md`;
  return {
    trimmed,
    baseDir,
    finalPath,
    toastName: finalPath.split("/").pop() ?? trimmed,
    initialContent: `# ${trimmed}\n\n`,
  };
}

export function resolveRenameTargetPath(fromPath: string, nextName: string): string {
  const slash = fromPath.lastIndexOf("/");
  const parentDir = slash > 0 ? fromPath.slice(0, slash) : "";
  return parentDir ? `${parentDir}/${nextName}` : nextName;
}

export function planMoveEntries(
  paths: ReadonlyArray<string>,
  targetDir: string,
): {
  cleanDir: string;
  validPaths: string[];
  moves: Array<{ from: string; to: string }>;
} {
  const cleanDir = normalizeRelativePath(targetDir);
  const validPaths = paths.filter((p) => !isDescendantOrSamePath(p, cleanDir));
  const moves: Array<{ from: string; to: string }> = [];
  for (const src of validPaths) {
    const baseName = src.split("/").pop() ?? src;
    const destPath = cleanDir ? `${cleanDir}/${baseName}` : baseName;
    if (destPath !== src) {
      moves.push({ from: src, to: destPath });
    }
  }
  return { cleanDir, validPaths, moves };
}

export function parseSpaceCollabFileUri(spaceSlug: string, targetUri: string): string | null {
  const canonicalMarker = `fdb://${spaceSlug}/vfs/file/`;
  const legacyMarker = `fdb://${spaceSlug}/file/`;
  const marker = targetUri.startsWith(canonicalMarker)
    ? canonicalMarker
    : targetUri.startsWith(legacyMarker)
      ? legacyMarker
      : null;
  if (!marker) return null;
  try {
    return decodeURIComponent(targetUri.slice(marker.length));
  } catch {
    return targetUri.slice(marker.length);
  }
}

export function computeUploadChunkPlan(
  fileSize: number,
  serverPartSize?: number,
  defaultPartSize = DEFAULT_UPLOAD_PART_SIZE,
): { partSize: number; totalParts: number; ranges: UploadChunkRange[] } {
  const safeSize = Math.max(0, fileSize);
  const partSize =
    typeof serverPartSize === "number" && serverPartSize > 0 ? serverPartSize : defaultPartSize;
  const totalParts = Math.max(1, Math.ceil(safeSize / partSize));
  const ranges: UploadChunkRange[] = [];
  for (let partIndex = 1; partIndex <= totalParts; partIndex += 1) {
    const start = (partIndex - 1) * partSize;
    const end = Math.min(safeSize, start + partSize);
    const startPct = Math.min(99, Math.round(((partIndex - 1) / totalParts) * 100));
    const donePct = Math.round((partIndex / totalParts) * 100);
    ranges.push({ partIndex, start, end, startPct, donePct });
  }
  return { partSize, totalParts, ranges };
}

export function selectDefaultProjectForMount<T extends { id: string; status?: string }>(
  projects: ReadonlyArray<T>,
): { usable: T[]; defaultProjectId: string } {
  const activeList = projects.filter((p) => p.status !== "archived");
  const usable = activeList.length > 0 ? activeList : [...projects];
  return {
    usable,
    defaultProjectId: usable[0]?.id ?? "",
  };
}

export function formatVersionTimelineDetail(note?: string, sizeBytes?: number): string {
  return [note, typeof sizeBytes === "number" ? formatBytes(sizeBytes) : ""]
    .filter(Boolean)
    .join(" · ");
}
