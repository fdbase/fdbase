/**
 * Pure domain helpers for FDBase Knowledge & Data Workbench views.
 * ZERO hardcoded mock/demo fixtures — views always display real server/workspace data
 * and clean empty states.
 */
import type { DataTableSortDirection, TreeItem } from "nsh/base";
import { compareLocaleText, resolvedBcp47, t } from "../../lib/i18n";
import type {
  KbNode,
  TableField,
  TableFieldType,
  TableRecord,
  TableSchema,
} from "../../lib/types";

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
  return [
    {
      key: "blank",
      label: t("tables.tpl.blank"),
      fields: [{ key: "title", name: t("tables.tpl.blankTitle"), field_type: "text" }],
    },
    {
      key: "tasks",
      label: t("tables.tpl.kanban"),
      fields: [
        { key: "title", name: t("tables.tpl.task"), field_type: "text" },
        {
          key: "status",
          name: t("tables.tpl.status"),
          field_type: "select",
          options_json: {
            options: [t("tables.tpl.todo"), t("tables.tpl.inProgress"), t("tables.tpl.done")],
          },
        },
        { key: "due_date", name: t("tables.tpl.dueDate"), field_type: "date" },
        { key: "done", name: t("tables.tpl.archived"), field_type: "boolean" },
      ],
    },
    {
      key: "sources",
      label: t("tables.tpl.resources"),
      fields: [
        { key: "title", name: t("tables.tpl.name"), field_type: "text" },
        {
          key: "topic",
          name: t("tables.tpl.category"),
          field_type: "select",
          options_json: {
            options: [t("tables.tpl.catTech"), t("tables.tpl.catProduct"), t("tables.tpl.catRef")],
          },
        },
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

export function formatCellValue(field: TableField, raw: unknown): string {
  if (raw === null || raw === undefined || raw === "") return "";
  if (field.type === "boolean") return raw ? t("common.yes") : t("common.no");
  if (field.type === "number" && typeof raw === "number") {
    return raw.toLocaleString(resolvedBcp47());
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item)).filter(Boolean).join(" · ");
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
): { groupField: TableField | null; columns: KanbanColumnGroup[] } {
  const groupField =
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
): { dateField: TableField | null; groups: CalendarDateGroup[] } {
  const dateField = fields.find((f) => f.type === "date") ?? null;
  const dated = new Map<string, TableRecord[]>();
  const undated: TableRecord[] = [];

  for (const rec of records) {
    let dayKey = "";
    if (dateField) {
      const raw = rec.cells[dateField.key];
      if (typeof raw === "string" && raw.trim()) {
        dayKey = raw.trim().slice(0, 10);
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
