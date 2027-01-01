/**
 * Pure domain helpers for FDBase Knowledge & Data Workbench views.
 * ZERO hardcoded mock/demo fixtures — views always display real server/workspace data
 * and clean empty states.
 */
import type { DataTableSortDirection, TreeItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { compareLocaleText, resolvedBcp47, t } from "../../lib/i18n";
import type { KbNode, ReorderWorkspaceNodeItem, TableField, TableFieldType, TableRecord, TableSchema, WorkspaceFilterKind, WorkspaceNode } from "../../lib/types";
import { isVirtualMemoryFileNode, isVirtualMemoryFolderNode, isVirtualMemoryNode } from "./workspaceProjection";
export * from "./workspaceProjection";

export interface MarkdownHeading {
  id: string;
  level: 1 | 2 | 3;
  text: string;
}

export interface PageBacklink {
  pageId: string;
  pageTitle: string;
  snippet: string;
}

export interface KanbanColumnGroup {
  key: string;
  label: string;
  records: TableRecord[];
}

export interface CalendarDateGroup {
  key: string;
  label: string;
  records: TableRecord[];
}

export type FilePreviewKind = "markdown" | "code" | "image" | "binary";

export interface TableStarterPreset {
  key: "blank" | "tasks" | "sources";
  label: string;
  fields: {
    key: string;
    name: string;
    field_type: TableFieldType;
    options_json?: Record<string, unknown>;
  }[];
}

export function getTableStarterPresets(): ReadonlyArray<TableStarterPreset> {
  const opt = (label: string, color: string) => ({ label, color });
  return [
    { key: "blank", label: t("tables.tpl.blank"), fields: [{ key: "title", name: t("tables.tpl.blankTitle"), field_type: "text" }] },
    {
      key: "tasks",
      label: t("tables.tpl.kanban"),
      fields: [
        { key: "title", name: t("tables.tpl.task"), field_type: "text" },
        { key: "status", name: t("tables.tpl.status"), field_type: "select", options_json: { options: [opt(t("tables.tpl.todo"), "gray"), opt(t("tables.tpl.inProgress"), "blue"), opt(t("tables.tpl.done"), "green")] } },
        { key: "due_date", name: t("tables.tpl.dueDate"), field_type: "date" },
        { key: "done", name: t("tables.tpl.archived"), field_type: "boolean" },
      ],
    },
    {
      key: "sources",
      label: t("tables.tpl.resources"),
      fields: [
        { key: "title", name: t("tables.tpl.name"), field_type: "text" },
        { key: "topic", name: t("tables.tpl.category"), field_type: "select", options_json: { options: [opt(t("tables.tpl.catTech"), "blue"), opt(t("tables.tpl.catProduct"), "amber"), opt(t("tables.tpl.catRef"), "slate")] } },
        { key: "url", name: t("tables.tpl.link"), field_type: "url" },
        { key: "date", name: t("tables.tpl.date"), field_type: "date" },
      ],
    },
  ];
}

export const TABLE_STARTER_PRESETS: ReadonlyArray<TableStarterPreset> = getTableStarterPresets();

/* ── Formatting Helpers ───────────────────────────────────────────────── */

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mo}-${dd} ${hh}:${mm}`;
}

export function stripMarkdownSummary(md: string | null | undefined, maxLen = 100): string {
  if (!md) return "";
  const cleaned = md
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, alias?: string) => alias ?? target)
    .replace(/[*_`~>]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/* ── Markdown Outline & WikiLinks Helpers ─────────────────────────────── */

export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  let inFence = false;
  const lines = markdown.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const level = match[1].length as 1 | 2 | 3;
    const text = match[2].replace(/\s+#+$/, "").trim();
    if (!text) continue;
    headings.push({
      id: `h-${idx}-${text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")}`,
      level,
      text,
    });
  }
  return headings;
}

export function extractWikiLinks(markdown: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const pattern = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  let match = pattern.exec(markdown);
  while (match !== null) {
    const target = match[1].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      results.push(target);
    }
    match = pattern.exec(markdown);
  }
  return results;
}

export function findBacklinks(
  pages: KbNode[],
  targetTitle: string,
  targetId: string,
): PageBacklink[] {
  const normalizedTarget = targetTitle.trim().toLowerCase();
  if (!normalizedTarget) return [];
  const backlinks: PageBacklink[] = [];
  for (const page of pages) {
    if (page.id === targetId || page.kind !== "page") continue;
    const md = page.content_markdown ?? "";
    const links = extractWikiLinks(md);
    if (!links.some((link) => link.toLowerCase() === normalizedTarget)) {
      continue;
    }
    const matchingLine =
      md
        .split(/\r?\n/)
        .find((line) => line.toLowerCase().includes(`[[${normalizedTarget}`)) ?? md;
    backlinks.push({
      pageId: page.id,
      pageTitle: page.title,
      snippet: stripMarkdownSummary(matchingLine, 90),
    });
  }
  return backlinks;
}

export function flattenKbNodes(nodes: KbNode[]): KbNode[] {
  const flat: KbNode[] = [];
  const visit = (list: KbNode[]) => {
    for (const node of list) {
      flat.push(node);
      if (node.children && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return flat;
}

export function buildKbTreeItems(
  nodes: KbNode[],
  allowedKinds: readonly KbNode["kind"][] = ["folder", "page"],
): TreeItem[] {
  const allowed = new Set(allowedKinds);
  const flat = flattenKbNodes(nodes).filter((n) => allowed.has(n.kind));
  const byId = new Map<string, KbNode>();
  for (const n of flat) {
    byId.set(n.id, n);
  }

  const childrenByParent = new Map<string, KbNode[]>();
  const roots: KbNode[] = [];
  for (const n of flat) {
    const parentId = n.parent_id ?? n.folder_id ?? null;
    if (parentId && byId.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(n);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(n);
    }
  }

  const sortNodes = (list: KbNode[]): KbNode[] =>
    [...list].sort((a, b) => {
      if (a.kind === "folder" && b.kind !== "folder") return -1;
      if (a.kind !== "folder" && b.kind === "folder") return 1;
      return compareLocaleText(a.title, b.title);
    });

  const toTreeItem = (node: KbNode): TreeItem => {
    const kids = sortNodes(childrenByParent.get(node.id) ?? []);
    if (node.kind === "folder") {
      return {
        id: node.id,
        label: node.title,
        expandable: true,
        children: kids.map(toTreeItem),
      };
    }
    return {
      id: node.id,
      label: node.title,
      children: kids.length > 0 ? kids.map(toTreeItem) : undefined,
    };
  };

  return sortNodes(roots).map(toTreeItem);
}

/* ── File Classification Helpers ──────────────────────────────────────── */

const CODE_EXTENSIONS: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  rs: "rust",
  py: "python",
  go: "go",
  json: "json",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  sh: "bash",
  zsh: "bash",
  css: "css",
  html: "html",
  xml: "xml",
  txt: "plaintext",
};

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp"]);
const MARKDOWN_EXTENSIONS = new Set(["md", "mdx", "markdown"]);

export function getFileExtension(name: string): string {
  const clean = name.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) return "";
  return clean.slice(dot + 1);
}

export function detectFilePreviewKind(name: string, mime?: string | null): FilePreviewKind {
  const ext = getFileExtension(name);
  if (MARKDOWN_EXTENSIONS.has(ext) || mime === "text/markdown") return "markdown";
  if (IMAGE_EXTENSIONS.has(ext) || (mime && mime.startsWith("image/"))) return "image";
  if (ext in CODE_EXTENSIONS || (mime && (mime.startsWith("text/") || mime === "application/json"))) {
    return "code";
  }
  return "binary";
}

export function detectCodeLanguage(name: string): string {
  const ext = getFileExtension(name);
  return CODE_EXTENSIONS[ext] ?? "plaintext";
}

/* ── Table Data Helpers ───────────────────────────────────────────────── */

export function slugifyFieldKey(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return ascii || `field_${Date.now().toString(36).slice(-4)}`;
}

export function getRecordTitle(record: TableRecord, fields: TableField[]): string {
  if (record.title && record.title.trim()) return record.title.trim();
  const firstText = fields.find((f) => f.type === "text") ?? fields[0];
  if (firstText) {
    const val = record.cells[firstText.key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return t("tables.recordFallback", { id: record.id.slice(0, 8) });
}

export interface RelationLinkItem {
  label: string;
  uri: string | null;
  raw: string;
}

export type ColumnAggregationSummary =
  | {
      fieldKey: string;
      fieldName: string;
      kind: "number";
      count: number;
      sum: number;
      avg: number;
    }
  | {
      fieldKey: string;
      fieldName: string;
      kind: "boolean";
      checked: number;
      total: number;
    };

export interface ParsedTargetUri {
  space: string | null;
  kind: string | null;
  targetId: string | null;
  recordId: string | null;
}

/** Parses `fdb://<space>/<kind>/<id>[/records/<recordId>]` into components. */
export function parseTargetUri(uri: string | null | undefined): ParsedTargetUri {
  if (!uri) return { space: null, kind: null, targetId: null, recordId: null };
  const trimmed = uri.trim();
  const match = /^fdb:\/\/([^/]+)\/([^/]+)\/([^/?#]+)(?:\/records\/([^/?#]+))?/i.exec(trimmed);
  if (!match) return { space: null, kind: null, targetId: null, recordId: null };
  return {
    space: decodeURIComponent(match[1]),
    kind: match[2].toLowerCase(),
    targetId: decodeURIComponent(match[3]),
    recordId: match[4] ? decodeURIComponent(match[4]) : null,
  };
}

export function extractTargetIdFromNode(node: WorkspaceNode): string {
  const parsed = parseTargetUri(node.target_uri);
  return parsed.targetId || node.id;
}

/**
 * Fallback synthesizer when `GET /api/v1/spaces/{space_id}/workspace/nodes` returns 404 or empty.
 * Aggregates `listKbTree` (folders/pages/files) and `listTables` into unified `WorkspaceNode[]`.
 */
export function synthesizeWorkspaceNodesFromFallback(
  spaceId: string,
  kbNodes: KbNode[],
  tables: TableSchema[],
): WorkspaceNode[] {
  const result: WorkspaceNode[] = [];
  const flatKb = flattenKbNodes(kbNodes);
  let pos = 1000;

  for (const kb of flatKb) {
    const kind = kb.kind === "folder" || kb.kind === "file" ? kb.kind : "page";
    result.push({
      id: `kb:${kb.id}`,
      space_id: kb.space_id || spaceId,
      parent_id: kb.parent_id ?? kb.folder_id ? `kb:${kb.parent_id ?? kb.folder_id}` : null,
      position: pos,
      provider_plugin: "core.workspace",
      node_kind: kind,
      target_uri: `fdb://${spaceId}/${kind}/${kb.id}`,
      title_cache: kb.title,
      icon: null,
      is_pinned: Boolean(kb.pinned),
      archived_at: null,
      created_at: kb.created_at,
      updated_at: kb.updated_at,
    });
    pos += 1000;
  }

  for (const tbl of tables) {
    result.push({
      id: `tbl:${tbl.id}`,
      space_id: tbl.space_id || spaceId,
      parent_id: null,
      position: pos,
      provider_plugin: "core.tables",
      node_kind: "table",
      target_uri: `fdb://${spaceId}/table/${tbl.id}`,
      title_cache: tbl.name,
      icon: null,
      is_pinned: false,
      archived_at: null,
      updated_at: tbl.updated_at,
    });
    pos += 1000;
  }

  return result;
}

/**
 * Filters unified workspace nodes by plugin enablement, node kind capsule, and search query.
 * Preserves ancestor folder/parent nodes when a descendant matches so tree nesting stays intact.
 */
export function filterWorkspaceNodes(
  nodes: WorkspaceNode[],
  opts: {
    kindFilter: WorkspaceFilterKind;
    query?: string;
    disabledPlugins?: ReadonlySet<string>;
  },
): WorkspaceNode[] {
  const disabled = opts.disabledPlugins ?? new Set<string>();
  const activeNodes = nodes.filter(
    (n) => !n.archived_at && !disabled.has(n.provider_plugin),
  );
  const query = (opts.query ?? "").trim().toLowerCase();
  const kindFilter = opts.kindFilter;

  if (kindFilter === "all" && !query) {
    return activeNodes;
  }

  const byId = new Map<string, WorkspaceNode>();
  for (const n of activeNodes) byId.set(n.id, n);

  const matchesLeaf = (node: WorkspaceNode): boolean => {
    const kindOk =
      kindFilter === "all"
        ? true
        : kindFilter === "page"
          ? node.node_kind === "page"
          : kindFilter === "table"
            ? node.node_kind === "table"
            : node.node_kind === "file";
    if (!kindOk) return false;
    if (!query) return true;
    return node.title_cache.toLowerCase().includes(query);
  };

  const keepIds = new Set<string>();
  for (const node of activeNodes) {
    if (!matchesLeaf(node)) continue;
    keepIds.add(node.id);
    // Walk ancestors so nested matching nodes keep their parent context
    let cursor = node.parent_id ?? null;
    const visited = new Set<string>([node.id]);
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = byId.get(cursor);
      if (!parent) break;
      keepIds.add(parent.id);
      cursor = parent.parent_id ?? null;
    }
  }

  return activeNodes.filter((n) => keepIds.has(n.id));
}

/** Prefix for synthetic disabled placeholder rows shown inside expanded empty nodes. */
export const WORKSPACE_EMPTY_CHILD_PREFIX = "__empty__:";

export function isWorkspaceEmptyPlaceholderId(id: string): boolean {
  return id.startsWith(WORKSPACE_EMPTY_CHILD_PREFIX);
}

export interface WorkspaceBreadcrumbItem {
  id: string;
  title: string;
  icon?: string | null;
  node_kind: WorkspaceNode["node_kind"];
}

/** Builds root-to-leaf breadcrumb segments for a workspace node (cycle-safe). */
export function buildWorkspaceBreadcrumbs(
  nodes: WorkspaceNode[],
  nodeId: string | null,
): WorkspaceBreadcrumbItem[] {
  if (!nodeId) return [];
  const byId = new Map<string, WorkspaceNode>();
  for (const n of nodes) byId.set(n.id, n);

  const chain: WorkspaceBreadcrumbItem[] = [];
  const visited = new Set<string>();
  let cursor: string | null = nodeId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    chain.push({
      id: node.id,
      title: node.title_cache || t("pages.untitled"),
      icon: node.icon ?? null,
      node_kind: node.node_kind,
    });
    cursor = node.parent_id ?? null;
  }
  chain.reverse();
  return chain;
}

/** Deterministic sibling ordering by `position`, then folder tie-breaker, then locale title. */
export function sortWorkspaceSiblings(list: WorkspaceNode[]): WorkspaceNode[] {
  return [...list].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    if (a.node_kind === "folder" && b.node_kind !== "folder") return -1;
    if (a.node_kind !== "folder" && b.node_kind === "folder") return 1;
    return compareLocaleText(a.title_cache, b.title_cache);
  });
}

function isNestableWorkspaceKind(kind: WorkspaceNode["node_kind"]): boolean {
  return kind === "page" || kind === "table" || kind === "folder";
}

/** Builds hierarchical NSH `TreeItem[]` from unified `WorkspaceNode[]` (universal nesting + read-only virtual memory). */
export function buildWorkspaceTreeItems(nodes: WorkspaceNode[]): TreeItem[] {
  const active = nodes.filter((n) => !n.archived_at);
  const byId = new Map<string, WorkspaceNode>();
  for (const n of active) byId.set(n.id, n);

  const childrenByParent = new Map<string, WorkspaceNode[]>();
  const roots: WorkspaceNode[] = [];

  for (const n of active) {
    const parentId = n.parent_id ?? null;
    if (parentId && byId.has(parentId) && parentId !== n.id) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(n);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(n);
    }
  }

  const visited = new Set<string>();
  const toTreeItem = (node: WorkspaceNode): TreeItem => {
    visited.add(node.id);
    const rawKids = (childrenByParent.get(node.id) ?? []).filter((k) => !visited.has(k.id));
    const kids = sortWorkspaceSiblings(rawKids);

    if (isVirtualMemoryFolderNode(node)) {
      return { id: node.id, label: node.title_cache || t("pages.untitled"), expandable: true, children: kids.map(toTreeItem) };
    }
    if (isVirtualMemoryFileNode(node)) {
      return { id: node.id, label: node.title_cache || t("pages.untitled") };
    }

    const canNest = isNestableWorkspaceKind(node.node_kind) || kids.length > 0;
    if (canNest) {
      const childItems: TreeItem[] =
        kids.length > 0
          ? kids.map(toTreeItem)
          : [{ id: `${WORKSPACE_EMPTY_CHILD_PREFIX}${node.id}`, label: t("workspace.noPagesInside"), disabled: true }];
      return { id: node.id, label: node.title_cache || t("pages.untitled"), expandable: true, children: childItems };
    }
    return { id: node.id, label: node.title_cache || t("pages.untitled") };
  };

  return sortWorkspaceSiblings(roots).map(toTreeItem);
}

/** Returns true if `candidateParentId` equals `movingNodeId` or is one of its descendants. */
export function isDescendantOrSelf(
  nodes: WorkspaceNode[],
  candidateParentId: string | null,
  movingNodeId: string,
): boolean {
  if (!candidateParentId) return false;
  if (candidateParentId === movingNodeId) return true;
  const byId = new Map<string, WorkspaceNode>();
  for (const n of nodes) byId.set(n.id, n);

  const visited = new Set<string>();
  let cursor: string | null = candidateParentId;
  while (cursor && !visited.has(cursor)) {
    if (cursor === movingNodeId) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parent_id ?? null;
  }
  return false;
}

/** Flattened tree-ordered move targets excluding `movingNodeId`, its descendants, files, and disabled plugins. */
export function buildFlatMoveDestinations(
  nodes: WorkspaceNode[],
  movingNodeId: string,
  disabledPlugins?: ReadonlySet<string>,
): { node: WorkspaceNode; depth: number }[] {
  const disabled = disabledPlugins ?? new Set<string>();
  const active = nodes.filter(
    (n) => !n.archived_at && !disabled.has(n.provider_plugin) && isNestableWorkspaceKind(n.node_kind),
  );
  const byId = new Map<string, WorkspaceNode>();
  for (const n of active) byId.set(n.id, n);

  const childrenByParent = new Map<string, WorkspaceNode[]>();
  const roots: WorkspaceNode[] = [];
  for (const n of active) {
    const pid = n.parent_id ?? null;
    if (pid && byId.has(pid) && pid !== n.id) {
      const list = childrenByParent.get(pid) ?? [];
      list.push(n);
      childrenByParent.set(pid, list);
    } else {
      roots.push(n);
    }
  }

  const out: { node: WorkspaceNode; depth: number }[] = [];
  const visited = new Set<string>();
  const walk = (list: WorkspaceNode[], depth: number) => {
    for (const item of sortWorkspaceSiblings(list)) {
      if (visited.has(item.id)) continue;
      if (isDescendantOrSelf(active, item.id, movingNodeId)) continue;
      visited.add(item.id);
      out.push({ node: item, depth });
      walk(childrenByParent.get(item.id) ?? [], depth + 1);
    }
  };
  walk(roots, 0);
  return out;
}

function getOrderedSiblings(nodes: WorkspaceNode[], nodeId: string): WorkspaceNode[] {
  const target = nodes.find((n) => n.id === nodeId && !n.archived_at);
  if (!target || isVirtualMemoryNode(target)) return [];
  const parentId = target.parent_id ?? null;
  const activeIds = new Set(nodes.filter((n) => !n.archived_at).map((n) => n.id));
  const normalizedTargetParent =
    parentId && activeIds.has(parentId) && parentId !== target.id ? parentId : null;

  const siblings = nodes.filter((n) => {
    if (n.archived_at || isVirtualMemoryNode(n)) return false;
    const pid = n.parent_id ?? null;
    const normalizedPid = pid && activeIds.has(pid) && pid !== n.id ? pid : null;
    return normalizedPid === normalizedTargetParent;
  });
  return sortWorkspaceSiblings(siblings);
}

/** Computes whether a node can be moved up or down within its sibling group. */
export function getSiblingMoveState(
  nodes: WorkspaceNode[],
  nodeId: string,
): { canMoveUp: boolean; canMoveDown: boolean } {
  const siblings = getOrderedSiblings(nodes, nodeId);
  const idx = siblings.findIndex((s) => s.id === nodeId);
  if (idx < 0) return { canMoveUp: false, canMoveDown: false };
  return {
    canMoveUp: idx > 0,
    canMoveDown: idx < siblings.length - 1,
  };
}

/** Swaps a node with its adjacent sibling and returns normalized `ReorderWorkspaceNodeItem[]`. */
export function computeSiblingReorderItems(
  nodes: WorkspaceNode[],
  nodeId: string,
  direction: "up" | "down",
): ReorderWorkspaceNodeItem[] | null {
  const siblings = getOrderedSiblings(nodes, nodeId);
  const idx = siblings.findIndex((s) => s.id === nodeId);
  if (idx < 0) return null;
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= siblings.length) return null;

  const reordered = [...siblings];
  const [moved] = reordered.splice(idx, 1);
  reordered.splice(swapIdx, 0, moved);

  return reordered.map((item, i) => ({
    id: item.id,
    parent_id: item.parent_id ?? null,
    position: (i + 1) * 1000,
  }));
}

/* ── W11 Cycle-Safe Drag-and-Drop Tree Reorder Helper ─────────────────── */

export interface TreeDropPlan {
  parent_id: string | null;
  orderedIds: string[];
  items: ReorderWorkspaceNodeItem[];
}

/**
 * Computes a cycle-safe reorder/reparent plan for dragging `draggedId` onto `targetId`
 * at `"before"`, `"inside"`, or `"after"`.
 *
 * Returns `null` if:
 * - either node does not exist (or is archived),
 * - `draggedId === targetId`,
 * - dropping into a non-nestable node kind (e.g. `file`),
 * - dropping onto or inside a descendant of `draggedId` (cycle guard), or
 * - the drop produces no parent or sibling-order change.
 */
export function computeTreeDropPlan(
  nodes: WorkspaceNode[],
  draggedId: string,
  targetId: string,
  position: TreeDropPosition,
): TreeDropPlan | null {
  if (!draggedId || !targetId || draggedId === targetId) return null;

  const active = nodes.filter((n) => !n.archived_at);
  const byId = new Map<string, WorkspaceNode>();
  for (const n of active) byId.set(n.id, n);

  const dragged = byId.get(draggedId);
  const target = byId.get(targetId);
  if (!dragged || !target) return null;
  if (isVirtualMemoryNode(dragged) || isVirtualMemoryNode(target)) return null;

  // Never allow dropping onto/under a descendant of draggedId (cycle prevention)
  if (isDescendantOrSelf(active, targetId, draggedId)) return null;

  const normalizeParent = (pid: string | null | undefined, selfId: string): string | null =>
    pid && byId.has(pid) && pid !== selfId ? pid : null;

  let nextParentId: string | null;
  if (position === "inside") {
    if (!isNestableWorkspaceKind(target.node_kind)) return null;
    nextParentId = target.id;
  } else {
    nextParentId = normalizeParent(target.parent_id, target.id);
  }

  if (nextParentId !== null && isDescendantOrSelf(active, nextParentId, draggedId)) {
    return null;
  }

  const currentSiblingsUnderTargetParent = sortWorkspaceSiblings(
    active.filter(
      (n) => !isVirtualMemoryNode(n) && normalizeParent(n.parent_id, n.id) === nextParentId,
    ),
  );
  const siblingsWithoutDragged = currentSiblingsUnderTargetParent.filter(
    (n) => n.id !== draggedId,
  );

  let orderedIds: string[];
  if (position === "inside") {
    orderedIds = [...siblingsWithoutDragged.map((s) => s.id), draggedId];
  } else {
    const targetIndex = siblingsWithoutDragged.findIndex((s) => s.id === targetId);
    if (targetIndex < 0) return null;
    const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
    orderedIds = siblingsWithoutDragged.map((s) => s.id);
    orderedIds.splice(insertIndex, 0, draggedId);
  }

  const draggedCurrentParent = normalizeParent(dragged.parent_id, dragged.id);
  const currentIds = currentSiblingsUnderTargetParent.map((s) => s.id);
  if (
    draggedCurrentParent === nextParentId &&
    currentIds.length === orderedIds.length &&
    currentIds.every((id, idx) => id === orderedIds[idx])
  ) {
    return null;
  }

  const items: ReorderWorkspaceNodeItem[] = orderedIds.map((id, idx) => ({
    id,
    parent_id: nextParentId,
    position: (idx + 1) * 1000,
  }));

  return {
    parent_id: nextParentId,
    orderedIds,
    items,
  };
}

/** Prunes deleted/archived node ids from an immutable workspace navigation history stack. */
export function pruneNavHistory(
  state: WorkspaceNavHistoryState,
  validIds: ReadonlySet<string>,
): WorkspaceNavHistoryState {
  if (state.entries.length === 0) return state;
  const nextEntries: string[] = [];
  let nextIndex = -1;
  for (let i = 0; i < state.entries.length; i += 1) {
    const id = state.entries[i];
    if (!validIds.has(id)) continue;
    if (nextEntries.length > 0 && nextEntries[nextEntries.length - 1] === id) {
      if (i <= state.index) nextIndex = nextEntries.length - 1;
      continue;
    }
    nextEntries.push(id);
    if (i <= state.index) {
      nextIndex = nextEntries.length - 1;
    }
  }
  if (nextEntries.length > 0 && nextIndex < 0) {
    nextIndex = 0;
  }
  return {
    entries: nextEntries,
    index: nextIndex,
  };
}

/* ── W12 Workspace Trash API Helpers ──────────────────────────────────── */

export async function listWorkspaceTrashNodes(
  spaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceNode[]> {
  const raw = await apiClient.get<WorkspaceNode[] | { nodes?: WorkspaceNode[] }>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/nodes/trash`,
    signal,
  );
  return Array.isArray(raw) ? raw : (raw?.nodes ?? []);
}

export async function restoreWorkspaceTrashNode(
  spaceId: string,
  nodeId: string,
  signal?: AbortSignal,
): Promise<WorkspaceNode> {
  return apiClient.post<WorkspaceNode>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/nodes/${encodeURIComponent(nodeId)}/restore`,
    undefined,
    signal,
  );
}

export async function permanentDeleteWorkspaceTrashNode(
  spaceId: string,
  nodeId: string,
  signal?: AbortSignal,
): Promise<{ deleted: boolean }> {
  const res = await apiClient.del<{ deleted?: boolean } | undefined>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/nodes/${encodeURIComponent(nodeId)}/permanent`,
    signal,
  );
  return { deleted: res?.deleted ?? true };
}

/** Parses `relation` cell values into clickable chips (`[[Title]]`, `fdb://...`, or `Label|fdb://...`). */
export function parseRelationLinks(raw: unknown): RelationLinkItem[] {
  if (raw === null || raw === undefined || raw === "") return [];
  const entries = Array.isArray(raw)
    ? raw.map((item) => String(item).trim()).filter(Boolean)
    : String(raw)
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);

  return entries.map((entry) => {
    const pipeIdx = entry.indexOf("|");
    if (pipeIdx > 0) {
      const left = entry.slice(0, pipeIdx).trim();
      const right = entry.slice(pipeIdx + 1).trim();
      if (right.startsWith("fdb://")) {
        return { label: left || right, uri: right, raw: entry };
      }
    }
    const wikiMatch = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(entry);
    if (wikiMatch) {
      const target = wikiMatch[1].trim();
      const alias = wikiMatch[2]?.trim();
      return { label: alias || target, uri: null, raw: entry };
    }
    if (entry.startsWith("fdb://")) {
      const parsed = parseTargetUri(entry);
      const label = parsed.recordId
        ? `${parsed.kind ?? "item"}:${parsed.recordId.slice(0, 8)}`
        : (parsed.targetId ?? entry);
      return { label, uri: entry, raw: entry };
    }
    return { label: entry, uri: null, raw: entry };
  });
}

/** Computes Grid bottom-bar aggregations (number sum/avg, boolean checked/total). */
export function computeTableAggregations(
  fields: TableField[],
  records: TableRecord[],
  resolveValue?: (rec: TableRecord, field: TableField) => unknown,
): ColumnAggregationSummary[] {
  const summaries: ColumnAggregationSummary[] = [];
  for (const field of fields) {
    if (field.type === "number") {
      let sum = 0;
      let count = 0;
      for (const rec of records) {
        const val = resolveValue ? resolveValue(rec, field) : rec.cells[field.key];
        if (typeof val === "number" && Number.isFinite(val)) {
          sum += val;
          count += 1;
        } else if (typeof val === "string" && val.trim() !== "") {
          const parsed = Number(val);
          if (Number.isFinite(parsed)) {
            sum += parsed;
            count += 1;
          }
        }
      }
      summaries.push({
        fieldKey: field.key,
        fieldName: field.name,
        kind: "number",
        count,
        sum,
        avg: count > 0 ? sum / count : 0,
      });
    } else if (field.type === "boolean") {
      let checked = 0;
      for (const rec of records) {
        const val = resolveValue ? resolveValue(rec, field) : rec.cells[field.key];
        if (Boolean(val)) checked += 1;
      }
      summaries.push({
        fieldKey: field.key,
        fieldName: field.name,
        kind: "boolean",
        checked,
        total: records.length,
      });
    }
  }
  return summaries;
}

export function formatCellValue(field: TableField, raw: unknown): string {
  if (raw === null || raw === undefined || raw === "") return "";
  if (field.type === "boolean") return raw ? t("common.yes") : t("common.no");
  if (field.type === "number" && typeof raw === "number") return raw.toLocaleString(resolvedBcp47());
  if (field.type === "relation") return parseRelationLinks(raw).map((l) => l.label).join(" · ");
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (item && typeof item === "object" ? String((item as Record<string, unknown>).label ?? (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).id ?? "") : String(item)))
      .filter(Boolean)
      .join(" · ");
  }
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.start === "string") return o.end ? `${o.start} ~ ${String(o.end)}` : o.start;
    return String(o.label ?? o.name ?? o.id ?? JSON.stringify(o));
  }
  return String(raw);
}

export function sortAndFilterRecords(
  records: TableRecord[],
  fields: TableField[],
  opts: {
    query?: string;
    filterField?: string;
    filterValue?: string;
    sortKey?: string;
    sortDirection?: DataTableSortDirection;
  },
): TableRecord[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const filterField = (opts.filterField ?? "").trim();
  const filterValue = (opts.filterValue ?? "").trim().toLowerCase();

  let list = records.filter((rec) => {
    if (filterField && filterValue) {
      const cell = rec.cells[filterField];
      const text = Array.isArray(cell) ? cell.join(" ").toLowerCase() : String(cell ?? "").toLowerCase();
      if (!text.includes(filterValue)) return false;
    }
    if (q) {
      const haystackParts: string[] = [rec.title ?? "", rec.body_markdown ?? ""];
      for (const f of fields) {
        const val = rec.cells[f.key];
        if (val !== null && val !== undefined) {
          haystackParts.push(Array.isArray(val) ? val.join(" ") : String(val));
        }
      }
      if (!haystackParts.join(" ").toLowerCase().includes(q)) {
        return false;
      }
    }
    return true;
  });

  if (opts.sortKey) {
    const key = opts.sortKey;
    const dir = opts.sortDirection === "descending" ? -1 : 1;
    const field = fields.find((f) => f.key === key);
    list = [...list].sort((a, b) => {
      const va = a.cells[key];
      const vb = b.cells[key];
      if (va === vb) return 0;
      if (va === null || va === undefined || va === "") return 1;
      if (vb === null || vb === undefined || vb === "") return -1;
      if (field?.type === "number") {
        return (Number(va) - Number(vb)) * dir;
      }
      if (field?.type === "boolean") {
        return (Number(Boolean(va)) - Number(Boolean(vb))) * dir;
      }
      return compareLocaleText(String(va), String(vb)) * dir;
    });
  }

  return list;
}

export function groupRecordsByKanban(
  fields: TableField[],
  records: TableRecord[],
  preferredGroupFieldKey?: string | null,
): { groupField: TableField | null; columns: KanbanColumnGroup[] } {
  const groupField =
    (preferredGroupFieldKey ? fields.find((f) => f.key === preferredGroupFieldKey) : null) ??
    fields.find((f) => f.type === "select") ??
    fields.find((f) => f.type === "text") ??
    null;

  const buckets = new Map<string, TableRecord[]>();
  if (groupField?.options) {
    for (const opt of groupField.options) {
      buckets.set(opt, []);
    }
  }

  const unassigned: TableRecord[] = [];
  for (const rec of records) {
    if (!groupField) {
      unassigned.push(rec);
      continue;
    }
    const raw = rec.cells[groupField.key];
    const label = typeof raw === "string" && raw.trim() ? raw.trim() : "";
    if (!label) {
      unassigned.push(rec);
    } else {
      const arr = buckets.get(label) ?? [];
      arr.push(rec);
      buckets.set(label, arr);
    }
  }

  const columns: KanbanColumnGroup[] = Array.from(buckets.entries()).map(([label, recs]) => ({
    key: label,
    label,
    records: recs,
  }));

  if (unassigned.length > 0 || columns.length === 0) {
    columns.push({
      key: "__unassigned__",
      label: groupField ? t("tables.ungrouped") : t("tables.allRecords"),
      records: unassigned,
    });
  }

  return { groupField, columns };
}

export function groupRecordsByCalendar(
  fields: TableField[],
  records: TableRecord[],
  preferredDateFieldKey?: string | null,
): { dateField: TableField | null; groups: CalendarDateGroup[] } {
  const dateField =
    (preferredDateFieldKey ? fields.find((f) => f.key === preferredDateFieldKey) : null) ??
    fields.find((f) => f.type === "date" || f.semantic_type === "date_range") ??
    null;
  const dated = new Map<string, TableRecord[]>();
  const undated: TableRecord[] = [];

  for (const rec of records) {
    let dayKey = "";
    if (dateField) {
      const raw = rec.cells[dateField.key];
      if (typeof raw === "string" && raw.trim()) dayKey = raw.trim().slice(0, 10);
      else if (raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as Record<string, unknown>).start === "string") {
        dayKey = String((raw as Record<string, unknown>).start).trim().slice(0, 10);
      }
    } else if (rec.updated_at) {
      dayKey = rec.updated_at.slice(0, 10);
    }

    if (!dayKey) {
      undated.push(rec);
    } else {
      const arr = dated.get(dayKey) ?? [];
      arr.push(rec);
      dated.set(dayKey, arr);
    }
  }

  const groups: CalendarDateGroup[] = Array.from(dated.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, recs]) => ({ key: label, label, records: recs }));

  if (undated.length > 0) {
    groups.push({ key: "__undated__", label: t("tables.undated"), records: undated });
  }

  return { dateField, groups };
}

export function buildRecordMarkdownProjection(
  table: TableSchema,
  record: TableRecord,
): string {
  const lines: string[] = [
    "---",
    `fdb_uri: "fdb://${table.space_id}/tables/${table.id}/records/${record.id}"`,
    `table: ${JSON.stringify(table.name)}`,
    `record_id: ${JSON.stringify(record.id)}`,
    `updated_at: ${JSON.stringify(record.updated_at)}`,
  ];
  for (const field of table.fields) {
    const val = record.cells[field.key];
    if (val !== null && val !== undefined && val !== "") {
      lines.push(`${field.key}: ${JSON.stringify(val)}`);
    }
  }
  lines.push("---", "");
  if (record.body_markdown?.trim()) {
    lines.push(record.body_markdown.trim(), "");
  }
  return lines.join("\n");
}

/* ── W21 Advanced Table Filter Groups & Multi-Level Sorting Helpers ───── */

export type TableFilterOperator =
  | "eq"
  | "neq"
  | "contains"
  | "not_contains"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "is_empty"
  | "is_not_empty"
  | "in";

export interface TableFilterCondition {
  field: string;
  op: TableFilterOperator;
  value?: unknown;
}

export interface TableFilterGroup {
  op: "and" | "or";
  conditions: Array<TableFilterCondition | TableFilterGroup>;
}

export interface TableSortRule {
  field: string;
  dir: "asc" | "desc";
}

export interface TableGroupByConfig {
  field: string;
  collapsed_groups?: string[];
}

function isTableFilterGroup(
  item: TableFilterCondition | TableFilterGroup,
): item is TableFilterGroup {
  return (
    "conditions" in item &&
    Array.isArray(item.conditions) &&
    (item.op === "and" || item.op === "or")
  );
}

function isEmptyCell(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  if (typeof raw === "string") return raw.trim() === "";
  if (Array.isArray(raw)) return raw.length === 0;
  return false;
}

function toComparableNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function cellToText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (Array.isArray(raw)) return raw.map((v) => String(v)).join(" ");
  return String(raw);
}

function evaluateTableCondition(record: TableRecord, cond: TableFilterCondition): boolean {
  const raw = record.cells[cond.field];
  switch (cond.op) {
    case "is_empty":
      return isEmptyCell(raw);
    case "is_not_empty":
      return !isEmptyCell(raw);
    case "eq": {
      if (isEmptyCell(raw) && isEmptyCell(cond.value)) return true;
      const na = toComparableNumber(raw);
      const nb = toComparableNumber(cond.value);
      if (na !== null && nb !== null) return na === nb;
      if (typeof raw === "boolean" || typeof cond.value === "boolean") {
        return Boolean(raw) === Boolean(cond.value);
      }
      return cellToText(raw).toLowerCase() === cellToText(cond.value).toLowerCase();
    }
    case "neq": {
      return !evaluateTableCondition(record, { ...cond, op: "eq" });
    }
    case "contains": {
      const needle = cellToText(cond.value).trim().toLowerCase();
      if (!needle) return true;
      return cellToText(raw).toLowerCase().includes(needle);
    }
    case "not_contains": {
      const needle = cellToText(cond.value).trim().toLowerCase();
      if (!needle) return true;
      return !cellToText(raw).toLowerCase().includes(needle);
    }
    case "in": {
      const allowed = Array.isArray(cond.value)
        ? cond.value.map((v) => String(v).toLowerCase())
        : String(cond.value ?? "")
            .split(",")
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean);
      if (allowed.length === 0) return false;
      if (Array.isArray(raw)) {
        return raw.some((v) => allowed.includes(String(v).toLowerCase()));
      }
      return allowed.includes(cellToText(raw).toLowerCase());
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (isEmptyCell(raw) || isEmptyCell(cond.value)) return false;
      const na = toComparableNumber(raw);
      const nb = toComparableNumber(cond.value);
      const cmp =
        na !== null && nb !== null
          ? na - nb
          : cellToText(raw).localeCompare(cellToText(cond.value));
      if (cond.op === "gt") return cmp > 0;
      if (cond.op === "gte") return cmp >= 0;
      if (cond.op === "lt") return cmp < 0;
      return cmp <= 0;
    }
    default:
      return true;
  }
}

export function evaluateTableFilterGroup(
  record: TableRecord,
  group: TableFilterGroup | null | undefined,
): boolean {
  if (!group || group.conditions.length === 0) return true;
  if (group.op === "or") {
    return group.conditions.some((entry) =>
      isTableFilterGroup(entry)
        ? evaluateTableFilterGroup(record, entry)
        : evaluateTableCondition(record, entry),
    );
  }
  return group.conditions.every((entry) =>
    isTableFilterGroup(entry)
      ? evaluateTableFilterGroup(record, entry)
      : evaluateTableCondition(record, entry),
  );
}

/**
 * Applies full-text query, recursive AND/OR `filterGroup`, and multi-level `sorts` to table records.
 */
export function applyAdvancedTableQuery(
  records: TableRecord[],
  fields: TableField[],
  opts: {
    query?: string;
    filterGroup?: TableFilterGroup | null;
    sorts?: TableSortRule[];
  },
): TableRecord[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const filtered = records.filter((rec) => {
    if (opts.filterGroup && !evaluateTableFilterGroup(rec, opts.filterGroup)) {
      return false;
    }
    if (q) {
      const parts: string[] = [rec.title ?? "", rec.body_markdown ?? ""];
      for (const f of fields) {
        const val = rec.cells[f.key];
        if (val !== null && val !== undefined) {
          parts.push(Array.isArray(val) ? val.join(" ") : String(val));
        }
      }
      if (!parts.join(" ").toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const sorts = opts.sorts ?? [];
  if (sorts.length === 0) return filtered;

  const fieldByKey = new Map<string, TableField>();
  for (const f of fields) fieldByKey.set(f.key, f);

  return [...filtered].sort((a, b) => {
    for (const rule of sorts) {
      const dir = rule.dir === "desc" ? -1 : 1;
      const va = a.cells[rule.field];
      const vb = b.cells[rule.field];
      if (va === vb) continue;
      if (isEmptyCell(va) && isEmptyCell(vb)) continue;
      if (isEmptyCell(va)) return 1;
      if (isEmptyCell(vb)) return -1;
      const field = fieldByKey.get(rule.field);
      let cmp = 0;
      if (field?.type === "number") {
        cmp = (Number(va) - Number(vb)) * dir;
      } else if (field?.type === "boolean") {
        cmp = (Number(Boolean(va)) - Number(Boolean(vb))) * dir;
      } else {
        cmp = compareLocaleText(cellToText(va), cellToText(vb)) * dir;
      }
      if (cmp !== 0) return cmp;
    }
    return 0;
  });
}

/* ── W4: Creatable Workspace Kinds & Default Monochrome Icon Mapping ──── */

export type CreatableWorkspaceKind = "page" | "table" | "file";

export interface CreatableKindMeta {
  kind: CreatableWorkspaceKind;
  icon: string;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
}

/**
 * Creatable workspace node types shown in unified `+` menus.
 * Intentionally excludes legacy `folder` (retained read-only for backward compatibility).
 */
export const CREATABLE_WORKSPACE_KINDS: readonly CreatableKindMeta[] = [
  {
    kind: "page",
    icon: "file-text",
    titleZh: "文档",
    titleEn: "Document",
    descZh: "块级文档、双链笔记与嵌套子页",
    descEn: "Block document, wiki-links & nested subpages",
  },
  {
    kind: "table",
    icon: "table-2",
    titleZh: "多维表格",
    titleEn: "Table",
    descZh: "表格、看板、画廊与日历多视图",
    descEn: "Structured grid, kanban, gallery & calendar views",
  },
  {
    kind: "file",
    icon: "paperclip",
    titleZh: "上传文件",
    titleEn: "Upload File",
    descZh: "导入 PDF、图片、代码或文档原件",
    descEn: "Import PDF, image, code or source files",
  },
] as const;

/** Maps a workspace node kind to its default monochrome ToneIcon name. */
export function defaultIconNameForWorkspaceKind(kind: string): string {
  switch (kind.trim().toLowerCase()) {
    case "page":
      return "file-text";
    case "table":
      return "table-2";
    case "file":
      return "paperclip";
    case "folder":
      return "folder";
    case "memory_projection_folder":
      return "brain";
    case "memory_projection_file":
      return "file-text";
    case "meeting":
      return "mic";
    case "calendar":
      return "calendar";
    default:
      return "file-text";
  }
}

/* ── W11: Tree Drag-and-Drop Reorder with Cycle Protection ────────────── */

export type TreeDropPosition = "before" | "after" | "inside";

export interface WorkspaceDropReorderItem {
  id: string;
  parent_id: string | null;
  sort_order: number;
}

/**
 * Returns `true` iff `candidateId` is a strict descendant of `ancestorId` in `nodes`.
 * Cycle-safe against malformed parent pointers.
 */
export function isWorkspaceDescendant(
  nodes: WorkspaceNode[],
  ancestorId: string,
  candidateId: string,
): boolean {
  if (!ancestorId || !candidateId || ancestorId === candidateId) return false;
  const byId = new Map<string, WorkspaceNode>();
  for (const n of nodes) byId.set(n.id, n);
  if (!byId.has(candidateId)) return false;

  const visited = new Set<string>([candidateId]);
  let cursor: string | null = byId.get(candidateId)?.parent_id ?? null;
  while (cursor && !visited.has(cursor)) {
    if (cursor === ancestorId) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parent_id ?? null;
  }
  return false;
}

function normalizeActiveParentId(
  node: WorkspaceNode,
  activeIds: ReadonlySet<string>,
): string | null {
  const pid = node.parent_id ?? null;
  return pid && activeIds.has(pid) && pid !== node.id ? pid : null;
}

/**
 * Validates whether `dragId` may be dropped `before` / `after` / `inside` `targetId`.
 * Rejects missing/archived nodes, self-drops, and dropping an ancestor onto/into its descendant.
 */
export function canDropWorkspaceNode(
  nodes: WorkspaceNode[],
  dragId: string,
  targetId: string,
  position: TreeDropPosition,
): boolean {
  if (!dragId || !targetId || dragId === targetId) return false;
  if (position !== "before" && position !== "after" && position !== "inside") return false;

  const active = nodes.filter((n) => !n.archived_at);
  const byId = new Map<string, WorkspaceNode>();
  const activeIds = new Set<string>();
  for (const n of active) {
    byId.set(n.id, n);
    activeIds.add(n.id);
  }

  const dragNode = byId.get(dragId);
  const targetNode = byId.get(targetId);
  if (!dragNode || !targetNode) return false;
  if (isVirtualMemoryNode(dragNode) || isVirtualMemoryNode(targetNode)) return false;

  if (isWorkspaceDescendant(active, dragId, targetId)) return false;

  const nextParentId =
    position === "inside" ? targetNode.id : normalizeActiveParentId(targetNode, activeIds);
  if (nextParentId === dragId) return false;
  if (nextParentId !== null && isWorkspaceDescendant(active, dragId, nextParentId)) {
    return false;
  }

  return true;
}

/**
 * Computes contiguous 0-based `sort_order` items for all affected sibling groups after
 * dropping `dragId` relative to `targetId` (`before` | `after` | `inside`).
 * Returns `null` if the drop is invalid (missing node, self-drop, virtual memory node, or cycle).
 */
export function buildReorderItemsAfterDrop(
  nodes: WorkspaceNode[],
  dragId: string,
  targetId: string,
  position: TreeDropPosition,
): Array<{ id: string; parent_id: string | null; sort_order: number }> | null {
  if (!canDropWorkspaceNode(nodes, dragId, targetId, position)) return null;

  const active = nodes.filter((n) => !n.archived_at);
  const byId = new Map<string, WorkspaceNode>();
  const activeIds = new Set<string>();
  for (const n of active) {
    byId.set(n.id, n);
    activeIds.add(n.id);
  }

  const dragNode = byId.get(dragId);
  const targetNode = byId.get(targetId);
  if (!dragNode || !targetNode) return null;

  const sourceParentId = normalizeActiveParentId(dragNode, activeIds);
  const destParentId =
    position === "inside" ? targetNode.id : normalizeActiveParentId(targetNode, activeIds);

  const siblingsOf = (parentId: string | null): WorkspaceNode[] =>
    sortWorkspaceSiblings(
      active.filter(
        (n) => !isVirtualMemoryNode(n) && normalizeActiveParentId(n, activeIds) === parentId,
      ),
    );

  const destOrdered = siblingsOf(destParentId).filter((n) => n.id !== dragId);
  if (position === "inside") {
    destOrdered.push(dragNode);
  } else {
    const targetIdx = destOrdered.findIndex((n) => n.id === targetId);
    if (targetIdx < 0) return null;
    const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
    destOrdered.splice(insertIdx, 0, dragNode);
  }

  const items: Array<{ id: string; parent_id: string | null; sort_order: number }> =
    destOrdered.map((node, idx) => ({
      id: node.id,
      parent_id: destParentId,
      sort_order: idx,
    }));

  if (sourceParentId !== destParentId) {
    const sourceRemaining = siblingsOf(sourceParentId).filter((n) => n.id !== dragId);
    for (let idx = 0; idx < sourceRemaining.length; idx += 1) {
      items.push({
        id: sourceRemaining[idx].id,
        parent_id: sourceParentId,
        sort_order: idx,
      });
    }
  }

  return items;
}

/* ── W12: Navigation History Stack & Trash Partitioning ───────────────── */

export const WORKSPACE_NAV_HISTORY_MAX_ENTRIES = 50;

export interface WorkspaceNavHistoryState {
  entries: string[];
  index: number;
}

/** Creates an empty (or single-entry) immutable workspace navigation history stack. */
export function createNavHistory(initialNodeId?: string | null): WorkspaceNavHistoryState {
  if (typeof initialNodeId === "string" && initialNodeId.length > 0) {
    return { entries: [initialNodeId], index: 0 };
  }
  return { entries: [], index: -1 };
}

/** Returns the currently active node id in the navigation history stack, or `null`. */
export function getCurrentNavNodeId(state: WorkspaceNavHistoryState): string | null {
  if (state.index < 0 || state.index >= state.entries.length) return null;
  return state.entries[state.index] ?? null;
}

/** Returns `true` when navigating backward in history is possible. */
export function canGoBackNav(state: WorkspaceNavHistoryState): boolean {
  return state.index > 0 && state.index < state.entries.length;
}

/** Returns `true` when navigating forward in history is possible. */
export function canGoForwardNav(state: WorkspaceNavHistoryState): boolean {
  return state.index >= 0 && state.index < state.entries.length - 1;
}

/**
 * Pushes `nodeId` onto the history stack (pure/immutable):
 * - Ignores empty ids and consecutive duplicate ids matching the current entry.
 * - Truncates any forward branch when pushing from the middle of the stack.
 * - Caps stack length at `maxEntries` (default 50).
 */
export function pushNavHistory(
  state: WorkspaceNavHistoryState,
  nodeId: string,
  maxEntries: number = WORKSPACE_NAV_HISTORY_MAX_ENTRIES,
): WorkspaceNavHistoryState {
  if (!nodeId) return state;
  const current = getCurrentNavNodeId(state);
  if (current === nodeId) return state;

  const base =
    state.index >= 0 && state.index < state.entries.length
      ? state.entries.slice(0, state.index + 1)
      : [];
  const next = [...base, nodeId];
  const limit = Math.max(1, Math.floor(maxEntries));
  const capped = next.length > limit ? next.slice(next.length - limit) : next;
  return {
    entries: capped,
    index: capped.length - 1,
  };
}

/** Moves one step backward in navigation history without mutating `state`. */
export function goBackNavHistory(state: WorkspaceNavHistoryState): WorkspaceNavHistoryState {
  if (!canGoBackNav(state)) return state;
  return {
    entries: [...state.entries],
    index: state.index - 1,
  };
}

/** Moves one step forward in navigation history without mutating `state`. */
export function goForwardNavHistory(state: WorkspaceNavHistoryState): WorkspaceNavHistoryState {
  if (!canGoForwardNav(state)) return state;
  return {
    entries: [...state.entries],
    index: state.index + 1,
  };
}

/** Partitions nodes into active (`archived_at` null/empty) and trashed (`archived_at` set). */
export function partitionWorkspaceTrash<T extends { archived_at?: string | null }>(
  nodes: T[],
): { active: T[]; trashed: T[] } {
  const active: T[] = [];
  const trashed: T[] = [];
  for (const node of nodes) {
    if (typeof node.archived_at === "string" && node.archived_at.trim().length > 0) {
      trashed.push(node);
    } else {
      active.push(node);
    }
  }
  return { active, trashed };
}
