import { isDescendantOrSamePath, type KBTreeNodeLike } from "./kb-tree-utils.ts";

export type DragMode = "idle" | "internal" | "external";

export interface MinimalTreeRow {
  relPath: string;
  parentPath: string;
  displayName: string;
  depth: number;
  isDir: boolean;
  isExpanded: boolean;
}

export type TreeKeyboardAction =
  | { type: "none" }
  | { type: "select-all" }
  | { type: "clear-selection" }
  | { type: "focus"; index: number; relPath: string; align: "nearest" | "start" }
  | { type: "expand-dir"; relPath: string }
  | { type: "toggle-dir"; relPath: string }
  | { type: "open-file"; index: number; relPath: string }
  | { type: "start-rename"; relPath: string }
  | { type: "delete-single"; index: number; relPath: string }
  | { type: "batch-trash" }
  | { type: "typeahead"; char: string };

export function deriveEffectivePinnedEntries<T extends KBTreeNodeLike>(
  rootItems: ReadonlyArray<T>,
  serverPinned: ReadonlyArray<T>,
): T[] {
  const map = new Map<string, T>();
  for (const item of rootItems) {
    const lower = item.rel_path.toLowerCase();
    if (lower === "memory.md" || lower === "skills") {
      map.set(item.rel_path, { ...item, pinned: true });
    }
  }
  for (const p of serverPinned) {
    map.set(p.rel_path, p);
  }
  return Array.from(map.values());
}

export function sortGitTreeEntries<T extends { kind: string; name: string }>(
  entries: ReadonlyArray<T>,
): T[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "tree" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

export function resolveCloudProviderLogoKey(store: {
  provider: string;
  name: string;
  root_ref?: string;
}): string {
  if (
    store.provider === "s3" &&
    `${store.name} ${store.root_ref ?? ""}`.toLowerCase().includes("r2")
  ) {
    return "r2";
  }
  if (store.provider === "feishu_drive") return "feishu";
  if (store.provider === "gdrive") return "google";
  if (store.provider === "onedrive" || store.provider === "sharepoint") return "azure";
  return store.provider;
}

export function resolveGitProviderLogoKey(repo: {
  provider?: string;
  remote_url: string;
}): "gitlab" | "gitea" | "github" {
  const combined = `${repo.provider ?? ""} ${repo.remote_url}`.toLowerCase();
  if (combined.includes("gitlab")) return "gitlab";
  if (combined.includes("gitea")) return "gitea";
  if (repo.provider === "github" || repo.remote_url.toLowerCase().includes("github")) {
    return "github";
  }
  return "gitea";
}

export function computeQuotaUsage(quota: { used_bytes: number; limit_bytes: number }): {
  percent: number;
  tone: "accent" | "warning" | "danger";
} {
  const percent =
    quota.limit_bytes > 0
      ? Math.min(100, Math.max(0, Math.round((quota.used_bytes / quota.limit_bytes) * 100)))
      : 0;
  const tone = percent >= 90 ? "danger" : percent >= 75 ? "warning" : "accent";
  return { percent, tone };
}

export function canDropInternalPaths(
  draggedPaths: ReadonlyArray<string>,
  targetDir: string,
): boolean {
  if (draggedPaths.length === 0) return false;
  for (const src of draggedPaths) {
    if (isDescendantOrSamePath(src, targetDir)) return false;
    const slash = src.lastIndexOf("/");
    const srcParent = slash > 0 ? src.slice(0, slash) : "";
    if (srcParent === targetDir) return false;
  }
  return true;
}

export function computeRangeSelection(
  rows: ReadonlyArray<{ relPath: string }>,
  anchorIdx: number,
  clickedIdx: number,
  existingSelection: ReadonlySet<string>,
): Set<string> {
  const start = Math.max(0, Math.min(anchorIdx, clickedIdx));
  const end = Math.min(rows.length - 1, Math.max(anchorIdx, clickedIdx));
  const next = new Set(existingSelection);
  for (let i = start; i <= end; i += 1) {
    const item = rows[i];
    if (item) next.add(item.relPath);
  }
  return next;
}

export function computeToggleSelection(
  relPath: string,
  existingSelection: ReadonlySet<string>,
): Set<string> {
  const next = new Set(existingSelection);
  if (next.has(relPath)) {
    next.delete(relPath);
  } else {
    next.add(relPath);
  }
  return next;
}

export function resolveActiveTargetDir(
  rows: ReadonlyArray<{ relPath: string; parentPath: string; isDir: boolean }>,
  focusedPath: string | null,
): string {
  if (!focusedPath) return "";
  const row = rows.find((r) => r.relPath === focusedPath);
  if (!row) return "";
  return row.isDir ? row.relPath : row.parentPath;
}

export function findTypeaheadMatchIndex(
  rows: ReadonlyArray<{ displayName: string }>,
  prefix: string,
): number {
  const needle = prefix.toLowerCase();
  if (!needle) return -1;
  return rows.findIndex((r) => r.displayName.toLowerCase().startsWith(needle));
}

export function resolveTreeKeyboardNavigation(input: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  rows: ReadonlyArray<MinimalTreeRow>;
  focusedPath: string | null;
  selectedCount: number;
}): TreeKeyboardAction {
  const { key, metaKey, ctrlKey, altKey, rows, focusedPath, selectedCount } = input;
  if (rows.length === 0) return { type: "none" };

  const currentIdx = Math.max(
    0,
    rows.findIndex((r) => r.relPath === focusedPath),
  );
  const currentRow = rows[currentIdx];

  if ((metaKey || ctrlKey) && key.toLowerCase() === "a") {
    return { type: "select-all" };
  }

  if (key === "Escape" && selectedCount > 0) {
    return { type: "clear-selection" };
  }

  if (key === "ArrowDown") {
    const nextIdx = Math.min(rows.length - 1, currentIdx + 1);
    return { type: "focus", index: nextIdx, relPath: rows[nextIdx].relPath, align: "nearest" };
  }

  if (key === "ArrowUp") {
    const prevIdx = Math.max(0, currentIdx - 1);
    return { type: "focus", index: prevIdx, relPath: rows[prevIdx].relPath, align: "nearest" };
  }

  if (key === "Home") {
    return { type: "focus", index: 0, relPath: rows[0].relPath, align: "start" };
  }

  if (key === "End") {
    const last = rows.length - 1;
    return { type: "focus", index: last, relPath: rows[last].relPath, align: "nearest" };
  }

  if (key === "ArrowRight" && currentRow) {
    if (currentRow.isDir) {
      if (!currentRow.isExpanded) {
        return { type: "expand-dir", relPath: currentRow.relPath };
      }
      if (currentIdx + 1 < rows.length) {
        const nextRow = rows[currentIdx + 1];
        if (nextRow.depth > currentRow.depth) {
          return {
            type: "focus",
            index: currentIdx + 1,
            relPath: nextRow.relPath,
            align: "nearest",
          };
        }
      }
    }
    return { type: "none" };
  }

  if (key === "ArrowLeft" && currentRow) {
    if (currentRow.isDir && currentRow.isExpanded) {
      return { type: "toggle-dir", relPath: currentRow.relPath };
    }
    if (currentRow.parentPath) {
      const parentIdx = rows.findIndex((r) => r.relPath === currentRow.parentPath);
      if (parentIdx >= 0) {
        return {
          type: "focus",
          index: parentIdx,
          relPath: rows[parentIdx].relPath,
          align: "nearest",
        };
      }
    }
    return { type: "none" };
  }

  if ((key === "Enter" || key === " ") && currentRow) {
    if (currentRow.isDir) {
      return { type: "toggle-dir", relPath: currentRow.relPath };
    }
    return { type: "open-file", index: currentIdx, relPath: currentRow.relPath };
  }

  if (key === "F2" && currentRow) {
    return { type: "start-rename", relPath: currentRow.relPath };
  }

  if ((key === "Delete" || key === "Backspace") && currentRow) {
    if (selectedCount > 1) {
      return { type: "batch-trash" };
    }
    return { type: "delete-single", index: currentIdx, relPath: currentRow.relPath };
  }

  if (key.length === 1 && !metaKey && !ctrlKey && !altKey) {
    return { type: "typeahead", char: key.toLowerCase() };
  }

  return { type: "none" };
}
