/**
 * tableHierarchyHelpers.ts — Pure parent-child tree flattening for Grid Hierarchy mode
 * (`parent_record_id` / `clear_parent`) with cycle protection and expand/collapse support.
 */
import type { TableRecord } from "../../lib/types";

export interface HierarchyRowItem {
  record: TableRecord;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  isCollapsed: boolean;
  parentId: string | null;
}

/**
 * Flattens records into a depth-annotated tree order respecting `parent_record_id`.
 * - Orphaned parent IDs (missing from `records`) are promoted to root level (`depth = 0`).
 * - Cycles are broken safely via ancestor tracking so rendering never loops infinitely.
 * - Collapsed parent nodes hide their descendants while keeping `hasChildren` & `childCount`.
 */
export function flattenRecordsHierarchy(
  records: readonly TableRecord[],
  collapsedIds: ReadonlySet<string> | readonly string[],
): HierarchyRowItem[] {
  if (records.length === 0) return [];
  const collapsed = collapsedIds instanceof Set ? collapsedIds : new Set(collapsedIds);
  const byId = new Map<string, TableRecord>();
  for (const rec of records) byId.set(rec.id, rec);

  const childrenMap = new Map<string, TableRecord[]>();
  const roots: TableRecord[] = [];

  for (const rec of records) {
    const rawParent = rec.parent_record_id?.trim() || null;
    if (rawParent && rawParent !== rec.id && byId.has(rawParent)) {
      const siblings = childrenMap.get(rawParent) ?? [];
      siblings.push(rec);
      childrenMap.set(rawParent, siblings);
    } else {
      roots.push(rec);
    }
  }

  const visited = new Set<string>();
  const out: HierarchyRowItem[] = [];

  const markSubtreeVisited = (nodeId: string) => {
    const kids = childrenMap.get(nodeId) ?? [];
    for (const child of kids) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      markSubtreeVisited(child.id);
    }
  };

  const walk = (node: TableRecord, depth: number, parentId: string | null) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const directChildren = (childrenMap.get(node.id) ?? []).filter((c) => !visited.has(c.id));
    const hasChildren = directChildren.length > 0;
    const isCollapsed = hasChildren && collapsed.has(node.id);
    out.push({
      record: node,
      depth,
      hasChildren,
      childCount: directChildren.length,
      isCollapsed,
      parentId,
    });
    if (isCollapsed) {
      markSubtreeVisited(node.id);
    } else {
      for (const child of directChildren) {
        walk(child, depth + 1, node.id);
      }
    }
  };

  for (const root of roots) {
    walk(root, 0, null);
  }
  // Safety pass: any records trapped in a pure cycle without a root are emitted at depth 0
  for (const rec of records) {
    if (!visited.has(rec.id)) {
      walk(rec, 0, null);
    }
  }
  return out;
}

export function toggleHierarchyCollapsed(
  current: readonly string[],
  recordId: string,
): string[] {
  return current.includes(recordId)
    ? current.filter((id) => id !== recordId)
    : [...current, recordId];
}
