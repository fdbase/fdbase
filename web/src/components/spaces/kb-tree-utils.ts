import type { FileIconStatus, FolderIconVariant } from "./file-kind.ts";

export type TreeSortBy = "name" | "updated" | "size";

export interface KBTreeNodeLike {
  id?: string;
  name: string;
  rel_path: string;
  kind: "folder" | "file";
  is_dir: boolean;
  size_bytes: number;
  mime_type: string;
  updated_at: string;
  pinned?: boolean;
  child_count?: number;
  has_error?: boolean;
  source_type?: string;
  cache_state?: string;
  refinery_status?: string;
  refinery_tier?: string;
  refinery_error?: string;
  sha256?: string;
  locked?: boolean;
  shared?: boolean;
}

export interface CompactFolderSegment {
  name: string;
  rel_path: string;
}

export interface FlattenedTreeRow<T extends KBTreeNodeLike = KBTreeNodeLike> {
  rowKey: string;
  relPath: string;
  parentPath: string;
  entry: T;
  displayName: string;
  compactSegments: CompactFolderSegment[];
  depth: number;
  guideColumns: boolean[];
  posInSet: number;
  setSize: number;
  isDir: boolean;
  isExpanded: boolean;
  hasChildren: boolean;
}

export function sortKBEntries<T extends KBTreeNodeLike>(
  entries: ReadonlyArray<T>,
  sortBy: TreeSortBy = "name",
): T[] {
  return [...entries].sort((a, b) => {
    const aDir = a.is_dir || a.kind === "folder";
    const bDir = b.is_dir || b.kind === "folder";
    // Folders ALWAYS first
    if (aDir !== bDir) return aDir ? -1 : 1;

    if (sortBy === "updated") {
      const aTime = a.updated_at ? Date.parse(a.updated_at) : 0;
      const bTime = b.updated_at ? Date.parse(b.updated_at) : 0;
      if (aTime !== bTime) return bTime - aTime;
    } else if (sortBy === "size") {
      const diff = (b.size_bytes ?? 0) - (a.size_bytes ?? 0);
      if (diff !== 0) return diff;
    }

    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

export interface FlattenVisibleTreeOptions<T extends KBTreeNodeLike = KBTreeNodeLike> {
  childrenByParent: Record<string, ReadonlyArray<T>>;
  expandedPaths: ReadonlySet<string>;
  sortBy?: TreeSortBy;
  compactFolders?: boolean;
  filterQuery?: string;
  /** Optional friendly label for `README.md` storefront index files in S0 UI (e.g. "分类首页"). */
  topicHomeLabel?: string;
}

export function formatFriendlyEntryName(
  name: string,
  isDir: boolean,
  topicHomeLabel?: string,
): string {
  if (!isDir && topicHomeLabel && name.toLowerCase() === "readme.md") {
    return topicHomeLabel;
  }
  return name;
}

function matchesFilterQuery(name: string, relPath: string, queryLower: string): boolean {
  if (!queryLower) return true;
  if (name.toLowerCase().includes(queryLower) || relPath.toLowerCase().includes(queryLower)) {
    return true;
  }
  // Subsequence fuzzy fallback for quick keyboard filtering
  const hay = relPath.toLowerCase();
  let qi = 0;
  for (let i = 0; i < hay.length && qi < queryLower.length; i += 1) {
    if (hay[i] === queryLower[qi]) qi += 1;
  }
  return qi === queryLower.length;
}

export function flattenVisibleTree<T extends KBTreeNodeLike = KBTreeNodeLike>({
  childrenByParent,
  expandedPaths,
  sortBy = "name",
  compactFolders = false,
  filterQuery = "",
  topicHomeLabel,
}: FlattenVisibleTreeOptions<T>): FlattenedTreeRow<T>[] {
  const queryLower = filterQuery.trim().toLowerCase();

  // When filtering, collect matching entries across all loaded directories as a clean flat/contextual list
  if (queryLower) {
    const allMatched: T[] = [];
    const seen = new Set<string>();
    for (const list of Object.values(childrenByParent)) {
      for (const item of list) {
        if (seen.has(item.rel_path)) continue;
        const itemIsDir = item.is_dir || item.kind === "folder";
        const friendlyName = formatFriendlyEntryName(item.name, itemIsDir, topicHomeLabel);
        if (
          matchesFilterQuery(item.name, item.rel_path, queryLower) ||
          matchesFilterQuery(friendlyName, item.rel_path, queryLower)
        ) {
          seen.add(item.rel_path);
          allMatched.push(item);
        }
      }
    }
    const sorted = sortKBEntries(allMatched, sortBy);
    return sorted.map((entry, idx) => {
      const isDir = entry.is_dir || entry.kind === "folder";
      const slash = entry.rel_path.lastIndexOf("/");
      const parentPath = slash > 0 ? entry.rel_path.slice(0, slash) : "";
      const loadedChildren = childrenByParent[entry.rel_path];
      const hasChildren =
        isDir && (loadedChildren ? loadedChildren.length > 0 : (entry.child_count ?? 1) > 0);
      const displayName = formatFriendlyEntryName(entry.name, isDir, topicHomeLabel);
      return {
        rowKey: entry.rel_path,
        relPath: entry.rel_path,
        parentPath,
        entry,
        displayName,
        compactSegments: [{ name: displayName, rel_path: entry.rel_path }],
        depth: 0,
        guideColumns: [],
        posInSet: idx + 1,
        setSize: sorted.length,
        isDir,
        isExpanded: isDir && expandedPaths.has(entry.rel_path),
        hasChildren,
      };
    });
  }

  const out: FlattenedTreeRow<T>[] = [];

  const visit = (parentPath: string, depth: number, ancestorGuides: boolean[]) => {
    const rawChildren = childrenByParent[parentPath];
    if (!rawChildren || rawChildren.length === 0) return;
    const sorted = sortKBEntries(rawChildren, sortBy);
    const setSize = sorted.length;

    for (let i = 0; i < sorted.length; i += 1) {
      const rawEntry = sorted[i];
      const isLast = i === setSize - 1;
      const isDir = rawEntry.is_dir || rawEntry.kind === "folder";

      let effectiveEntry = rawEntry;
      const compactSegments: CompactFolderSegment[] = [
        { name: rawEntry.name, rel_path: rawEntry.rel_path },
      ];

      // Compact Folders: collapse linear chains of single-child folders when loaded
      if (compactFolders && isDir) {
        let current = rawEntry;
        const guard = new Set<string>([current.rel_path]);
        while (true) {
          const kids = childrenByParent[current.rel_path];
          if (!kids || kids.length !== 1) break;
          const onlyChild = kids[0];
          const childIsDir = onlyChild.is_dir || onlyChild.kind === "folder";
          if (!childIsDir || guard.has(onlyChild.rel_path)) break;
          // Only collapse if parent is expanded OR we want single-folder chain compacting when already loaded
          if (!expandedPaths.has(current.rel_path)) break;
          guard.add(onlyChild.rel_path);
          compactSegments.push({ name: onlyChild.name, rel_path: onlyChild.rel_path });
          current = onlyChild;
        }
        effectiveEntry = current;
      }

      const effectiveChildren = childrenByParent[effectiveEntry.rel_path];
      const isExpanded = isDir && expandedPaths.has(effectiveEntry.rel_path);
      const hasChildren =
        isDir &&
        (effectiveChildren !== undefined
          ? effectiveChildren.length > 0
          : effectiveEntry.child_count === undefined || effectiveEntry.child_count > 0);

      out.push({
        rowKey: effectiveEntry.rel_path,
        relPath: effectiveEntry.rel_path,
        parentPath,
        entry: effectiveEntry,
        displayName: isDir
          ? compactSegments.map((s) => s.name).join(" / ")
          : formatFriendlyEntryName(effectiveEntry.name, false, topicHomeLabel),
        compactSegments,
        depth,
        guideColumns: ancestorGuides,
        posInSet: i + 1,
        setSize,
        isDir,
        isExpanded,
        hasChildren,
      });

      if (isExpanded && effectiveChildren && effectiveChildren.length > 0) {
        visit(effectiveEntry.rel_path, depth + 1, [...ancestorGuides, !isLast]);
      }
    }
  };

  visit("", 0, []);
  return out;
}

export function isDescendantOrSamePath(fromPath: string, targetDir: string): boolean {
  const normFrom = fromPath.replace(/^\/+|\/+$/g, "");
  const normTarget = targetDir.replace(/^\/+|\/+$/g, "");
  if (!normFrom) return false;
  return normTarget === normFrom || normTarget.startsWith(`${normFrom}/`);
}

export function validateEntryName(rawName: string): { valid: boolean; reason?: string } {
  const name = rawName.trim();
  if (!name) return { valid: false, reason: "empty" };
  if (name === "." || name === "..") return { valid: false, reason: "reserved" };
  if (name.includes("/") || name.includes("\\")) return { valid: false, reason: "slash" };
  if (name.length > 200) return { valid: false, reason: "too_long" };
  for (let i = 0; i < name.length; i += 1) {
    if (name.charCodeAt(i) < 32) return { valid: false, reason: "control_char" };
  }
  return { valid: true };
}

export function getRenameSelectionEnd(name: string, isDir: boolean): number {
  if (isDir || !name) return name.length;
  const lower = name.toLowerCase();
  const doubleExts = [".sqpkg.zip", ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];
  for (const dext of doubleExts) {
    if (lower.endsWith(dext) && name.length > dext.length) {
      return name.length - dext.length;
    }
  }
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx <= 0) return name.length;
  return dotIdx;
}

export function resolveEntryFolderVariant(
  entry: KBTreeNodeLike,
  isExpanded: boolean,
  loadedChildCount?: number,
): FolderIconVariant {
  if (entry.source_type === "git") return "git";
  if (entry.source_type === "cloud") return "cloud";
  if (entry.shared) return "shared";
  const lower = entry.rel_path.toLowerCase();
  if (entry.pinned || lower === "skills") return "pinned";
  const count = loadedChildCount ?? entry.child_count;
  if (count === 0) return "empty";
  return isExpanded ? "open" : "closed";
}

export interface ResolveEntryFileStatusOptions {
  includeRefinery?: boolean;
}

export function resolveEntryFileStatus(
  entry: KBTreeNodeLike,
  options?: ResolveEntryFileStatusOptions,
): FileIconStatus | null {
  if (entry.cache_state === "none") return "cloud-uncached";
  if (entry.locked) return "locked";
  if (options?.includeRefinery === false) return null;
  switch (entry.refinery_status) {
    case "pending":
      return "pending";
    case "queued":
      return "queued";
    case "parsing":
      return "parsing";
    case "partial":
      return "partial";
    case "failed":
      return "failed";
    case "indexed":
    case "ready":
      return "indexed";
    default:
      return null;
  }
}

export function getAncestorPaths(relPath: string): string[] {
  const clean = relPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return [];
  const parts = clean.split("/").filter(Boolean);
  const ancestors: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    ancestors.push(parts.slice(0, i + 1).join("/"));
  }
  return ancestors;
}
