/**
 * Home Bento Canvas defaults, pure discrete grid packing / reflow algorithms,
 * local `Storage` persistence + undo helpers, and offline fallback resolver.
 *
 * Pure algorithms here have zero UI coupling so they can be exhaustively unit tested.
 */
import { Storage } from "nsh";
import { t } from "../../lib/i18n";
import type {
  ApprovalItem,
  CanvasLayout,
  CanvasRecord,
  CanvasSourcesResponse,
  CanvasWidgetItem,
  CanvasWidgetSourceItem,
  ConversationItem,
  KbNode,
  ResolvedWidgetData,
  TableSchema,
  WidgetSize,
} from "../../lib/types";
import { formatShortDateTime } from "../workspace/workspaceData";

export interface GridSpan {
  w: number;
  h: number;
}

export const ALL_WIDGET_SIZES: WidgetSize[] = ["1x1", "2x1", "1x2", "2x2", "4x1", "4x2"];

/** Maps a discrete WidgetSize token to column/row spans, clamped to `columns`. */
export function sizeToSpan(size: WidgetSize, columns = 4): GridSpan {
  const safeCols = Math.max(1, Math.floor(columns));
  let w = 1;
  let h = 1;
  switch (size) {
    case "2x1":
      w = 2;
      h = 1;
      break;
    case "1x2":
      w = 1;
      h = 2;
      break;
    case "2x2":
      w = 2;
      h = 2;
      break;
    case "4x1":
      w = 4;
      h = 1;
      break;
    case "4x2":
      w = 4;
      h = 2;
      break;
    default:
      w = 1;
      h = 1;
      break;
  }
  return { w: Math.min(w, safeCols), h };
}

/** Responsive column breakpoint: >=960px → 4 cols, >=600px → 2 cols, else 1 col. */
export function resolveGridColumns(viewportWidth: number): number {
  if (viewportWidth >= 960) return 4;
  if (viewportWidth >= 600) return 2;
  return 1;
}

function isAreaFree(
  occupied: Set<string>,
  x: number,
  y: number,
  w: number,
  h: number,
  columns: number,
): boolean {
  if (x < 0 || y < 0 || x + w > columns) return false;
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      if (occupied.has(`${x + dx},${y + dy}`)) return false;
    }
  }
  return true;
}

function markArea(occupied: Set<string>, x: number, y: number, w: number, h: number): void {
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      occupied.add(`${x + dx},${y + dy}`);
    }
  }
}

/** Finds the first available (x, y) slot scanning row-major from (0, 0). */
export function findNextFreeSlot(
  widgets: readonly CanvasWidgetItem[],
  size: WidgetSize,
  columns = 4,
): { x: number; y: number } {
  const safeCols = Math.max(1, Math.floor(columns));
  const occupied = new Set<string>();
  for (const item of widgets) {
    const span = sizeToSpan(item.size, safeCols);
    const cx = Math.max(0, Math.min(item.x, safeCols - span.w));
    const cy = Math.max(0, item.y);
    markArea(occupied, cx, cy, span.w, span.h);
  }
  const target = sizeToSpan(size, safeCols);
  for (let y = 0; y < 200; y += 1) {
    for (let x = 0; x <= safeCols - target.w; x += 1) {
      if (isAreaFree(occupied, x, y, target.w, target.h, safeCols)) {
        return { x, y };
      }
    }
  }
  return { x: 0, y: 0 };
}

/**
 * Deterministic collision-free grid packer.
 * Preserves each widget's preferred (y, x) ordering while pulling cards up into
 * free cells (compact vertical packing) and guaranteeing zero overlap / out-of-bounds.
 */
export function packGrid(
  widgets: readonly CanvasWidgetItem[],
  columns = 4,
  pinnedId?: string,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const occupied = new Set<string>();
  const placed = new Map<string, CanvasWidgetItem>();

  // If a widget was explicitly dropped/pinned at a cell, place it first at clamped (x, y)
  if (pinnedId) {
    const pinned = widgets.find((w) => w.id === pinnedId);
    if (pinned) {
      const span = sizeToSpan(pinned.size, safeCols);
      const px = Math.max(0, Math.min(pinned.x, safeCols - span.w));
      const py = Math.max(0, pinned.y);
      markArea(occupied, px, py, span.w, span.h);
      placed.set(pinned.id, { ...pinned, x: px, y: py });
    }
  }

  // Sort remaining widgets by visual reading order (y asc, x asc)
  const rest = widgets
    .filter((w) => w.id !== pinnedId)
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));

  for (const item of rest) {
    const span = sizeToSpan(item.size, safeCols);
    const prefX = Math.max(0, Math.min(item.x, safeCols - span.w));
    const prefY = Math.max(0, item.y);

    // Try compacting from y=0 upwards, preferring prefX when at prefY
    let placedX = -1;
    let placedY = -1;
    if (isAreaFree(occupied, prefX, prefY, span.w, span.h, safeCols)) {
      // Check if we can pull it straight up in the same column
      let bestY = prefY;
      while (bestY > 0 && isAreaFree(occupied, prefX, bestY - 1, span.w, span.h, safeCols)) {
        bestY -= 1;
      }
      placedX = prefX;
      placedY = bestY;
    } else {
      outer: for (let y = 0; y < 200; y += 1) {
        for (let x = 0; x <= safeCols - span.w; x += 1) {
          if (isAreaFree(occupied, x, y, span.w, span.h, safeCols)) {
            placedX = x;
            placedY = y;
            break outer;
          }
        }
      }
    }
    if (placedX < 0) {
      placedX = 0;
      placedY = 0;
    }
    markArea(occupied, placedX, placedY, span.w, span.h);
    placed.set(item.id, { ...item, x: placedX, y: placedY });
  }

  // Return in stable visual reading order
  return Array.from(placed.values()).sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
}

/** Moves a widget to target (x, y) clamped to grid bounds and reflows collisions. */
export function moveWidgetToCell(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  targetX: number,
  targetY: number,
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const updated = widgets.map((item) => {
    if (item.id !== widgetId) return item;
    const span = sizeToSpan(item.size, safeCols);
    return {
      ...item,
      x: Math.max(0, Math.min(Math.round(targetX), safeCols - span.w)),
      y: Math.max(0, Math.round(targetY)),
    };
  });
  return packGrid(updated, safeCols, widgetId);
}

/** Resizes a widget (respecting `supported_sizes` when present) and reflows collisions. */
export function resizeWidget(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  nextSize: WidgetSize,
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const updated = widgets.map((item) => {
    if (item.id !== widgetId) return item;
    const allowed = item.supported_sizes?.length ? item.supported_sizes : ALL_WIDGET_SIZES;
    if (!allowed.includes(nextSize)) return item;
    const span = sizeToSpan(nextSize, safeCols);
    return {
      ...item,
      size: nextSize,
      x: Math.max(0, Math.min(item.x, safeCols - span.w)),
    };
  });
  return packGrid(updated, safeCols, widgetId);
}

/** Moves a widget earlier (-1) or later (+1) in reading order (keyboard/button a11y). */
export function shiftWidgetOrder(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  delta: -1 | 1,
  columns = 4,
): CanvasWidgetItem[] {
  const sorted = packGrid(widgets, columns);
  const idx = sorted.findIndex((w) => w.id === widgetId);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= sorted.length) return sorted;

  const swapped = [...sorted];
  const [moved] = swapped.splice(idx, 1);
  swapped.splice(targetIdx, 0, moved);

  // Re-pack from scratch in the new sequential order
  const safeCols = Math.max(1, Math.floor(columns));
  const placed: CanvasWidgetItem[] = [];
  for (const item of swapped) {
    const slot = findNextFreeSlot(placed, item.size, safeCols);
    placed.push({ ...item, x: slot.x, y: slot.y });
  }
  return placed;
}

/** Computes total occupied rows for grid container height calculation. */
export function computeGridRows(widgets: readonly CanvasWidgetItem[], columns = 4): number {
  const safeCols = Math.max(1, Math.floor(columns));
  let maxRow = 1;
  for (const item of widgets) {
    const span = sizeToSpan(item.size, safeCols);
    maxRow = Math.max(maxRow, item.y + span.h);
  }
  return maxRow;
}

/* ── Default Home Template & Built-in Sources ────────────────────────── */

export function createDefaultHomeLayout(): CanvasLayout {
  const targetDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  return {
    version: 1,
    columns: 4,
    widgets: [
      {
        id: "w-calendar-docs",
        source_id: "builtin.calendar_docs",
        title: t("widget.default.calendarDocs"),
        icon: "book-open",
        size: "2x1",
        supported_sizes: ["2x1", "2x2", "4x1"],
        x: 0,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/pages",
      },
      {
        id: "w-recent-chats",
        source_id: "builtin.recent_chats",
        title: t("widget.default.recentChats"),
        icon: "message-square",
        size: "1x1",
        supported_sizes: ["1x1", "2x1", "1x2"],
        x: 2,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/agent",
      },
      {
        id: "w-countdown",
        source_id: "builtin.countdown",
        title: t("widget.default.countdown"),
        icon: "bell",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 3,
        y: 0,
        appearance: { surface: "inverted" },
        config: {
          label: t("widget.default.countdownLabel"),
          target_at: targetDate,
        },
      },
      {
        id: "w-checklist",
        source_id: "builtin.checklist",
        title: t("widget.default.checklist"),
        icon: "check",
        size: "1x1",
        supported_sizes: ["1x1", "2x1", "1x2"],
        x: 0,
        y: 1,
        appearance: { surface: "default" },
        config: {
          items: [
            { id: "chk-1", label: t("home.newDoc"), checked: false },
            { id: "chk-2", label: t("home.newChat"), checked: false },
          ],
        },
      },
      {
        id: "w-tables-overview",
        source_id: "builtin.tables_overview",
        title: t("widget.default.tablesOverview"),
        icon: "table-2",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "2x2"],
        x: 1,
        y: 1,
        appearance: { surface: "default" },
        uri: "fdb://space/tables",
      },
      {
        id: "w-quick-actions",
        source_id: "builtin.quick_actions",
        title: t("widget.default.quickActions"),
        icon: "blocks",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 3,
        y: 1,
        appearance: { surface: "default" },
      },
    ],
  };
}

export function createDefaultCanvasRecord(spaceId: string): CanvasRecord {
  return {
    id: `local-home-${spaceId}`,
    space_id: spaceId,
    scope_type: "home",
    title: t("home.pageDefault"),
    layout: createDefaultHomeLayout(),
    revision: 1,
    is_default: true,
    updated_at: new Date().toISOString(),
  };
}

export function getBuiltinWidgetSources(tables: readonly TableSchema[]): CanvasSourcesResponse {
  const builtins: CanvasWidgetSourceItem[] = [
    {
      source_id: "builtin.calendar_docs",
      category: "builtin",
      title: t("widget.default.calendarDocs"),
      icon: "book-open",
      default_size: "2x1",
      supported_sizes: ["2x1", "2x2", "4x1"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.recent_chats",
      category: "builtin",
      title: t("widget.default.recentChats"),
      icon: "message-square",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1", "1x2"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.tables_overview",
      category: "builtin",
      title: t("widget.default.tablesOverview"),
      icon: "table-2",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.checklist",
      category: "builtin",
      title: t("widget.default.checklist"),
      icon: "check",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1", "1x2"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.countdown",
      category: "builtin",
      title: t("widget.default.countdown"),
      icon: "bell",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "inverted" },
    },
    {
      source_id: "builtin.workspace_stats",
      category: "builtin",
      title: t("widget.default.workspaceStats"),
      icon: "brain",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "4x1"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.quick_actions",
      category: "builtin",
      title: t("widget.default.quickActions"),
      icon: "blocks",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.approvals",
      category: "builtin",
      title: t("widget.default.approvals"),
      icon: "bell",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
    },
  ];

  const tableSources: CanvasWidgetSourceItem[] = tables.map((tbl) => ({
    source_id: `table.${tbl.id}`,
    category: "table",
    title: tbl.name,
    description: tbl.description ?? undefined,
    icon: "table-2",
    default_size: "2x1",
    supported_sizes: ["1x1", "2x1", "2x2"],
    default_appearance: { surface: "default" },
    table_id: tbl.id,
    fields: tbl.fields,
    default_config: {
      table_id: tbl.id,
      chart_type: "bar",
      agg_op: "count",
      group_by: tbl.fields.find((f) => f.type === "select")?.key ?? "",
    },
  }));

  return { builtins, tables: tableSources, plugins: [] };
}

/* ── Local Storage Persistence (Offline Fallback) ────────────────────── */

function storageKey(spaceId: string): string {
  return `fdbase.home.canvas.v1.${spaceId}`;
}

export async function loadLocalCanvases(spaceId: string): Promise<CanvasRecord[] | null> {
  try {
    const raw = await Storage.getItem(storageKey(spaceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CanvasRecord[];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function saveLocalCanvases(spaceId: string, canvases: CanvasRecord[]): void {
  try {
    void Storage.setItem(storageKey(spaceId), JSON.stringify(canvases));
  } catch {
    // ignore storage quota errors
  }
}

/* ── Local Offline Resolver (Builds Standard Primitives from Live Workspace Data) ── */

export interface LocalWorkspaceSnapshot {
  spaceId: string;
  docs: KbNode[];
  tables: TableSchema[];
  conversations: ConversationItem[];
  approvals: ApprovalItem[];
}

export function resolveWidgetsLocally(
  widgets: readonly CanvasWidgetItem[],
  snapshot: LocalWorkspaceSnapshot,
): Record<string, ResolvedWidgetData> {
  const out: Record<string, ResolvedWidgetData> = {};
  const sortedDocs = [...snapshot.docs]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 6);
  const sortedTables = [...snapshot.tables]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 6);
  const sortedConvs = [...snapshot.conversations]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 5);
  const pendingApprovals = snapshot.approvals.filter((a) => a.status === "pending");

  for (const w of widgets) {
    const baseTitle = w.title || w.source_id;
    if (w.source_id === "builtin.calendar_docs") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.calendarDocs"),
        icon: w.icon || "book-open",
        uri: "fdb://space/pages",
        spec: {
          kind: "split",
          ratio: 0.45,
          left: {
            kind: "calendar",
            selected_date: new Date().toISOString().slice(0, 10),
            events: sortedDocs.slice(0, 3).map((d) => ({
              date: (d.updated_at || new Date().toISOString()).slice(0, 10),
              title: d.title,
              uri: d.kind === "file" ? `fdb://space/files/${d.id}` : `fdb://space/pages/${d.id}`,
            })),
          },
          right: {
            kind: "list",
            empty_text: t("home.noDocs"),
            items: sortedDocs.map((d) => ({
              id: `home-recent-${d.id}`,
              title: d.title,
              meta: formatShortDateTime(d.updated_at),
              icon: d.kind === "file" ? "folder" : "file-text",
              uri: d.kind === "file" ? `fdb://space/files/${d.id}` : `fdb://space/pages/${d.id}`,
            })),
          },
        },
      };
    } else if (w.source_id === "builtin.recent_chats") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.recentChats"),
        icon: w.icon || "message-square",
        uri: "fdb://space/agent",
        spec: {
          kind: "list",
          empty_text: t("agent.threads.empty"),
          items: sortedConvs.map((c) => ({
            id: `home-conv-${c.id}`,
            title: c.title,
            meta: formatShortDateTime(c.updated_at),
            icon: "message-square",
            uri: `fdb://space/agent/${c.id}`,
            badge: c.needs_approval
              ? { label: t("notif.needsYou"), tone: "warning" }
              : undefined,
          })),
        },
      };
    } else if (w.source_id === "builtin.tables_overview") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.tablesOverview"),
        icon: w.icon || "table-2",
        uri: "fdb://space/tables",
        spec: {
          kind: "list",
          empty_text: t("tables.emptyList"),
          items: sortedTables.map((tb) => ({
            id: `home-table-${tb.id}`,
            title: tb.name,
            meta:
              tb.record_count != null
                ? `${tb.record_count}`
                : formatShortDateTime(tb.updated_at),
            icon: "table-2",
            uri: `fdb://space/tables/${tb.id}`,
          })),
        },
      };
    } else if (w.source_id === "builtin.countdown") {
      const cfg = (w.config ?? {}) as { label?: string; target_at?: string; sublabel?: string };
      const fallbackDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.countdown"),
        icon: w.icon || "bell",
        spec: {
          kind: "countdown",
          label: cfg.label || t("widget.default.countdownLabel"),
          target_at: cfg.target_at || fallbackDate,
          sublabel: cfg.sublabel,
          unit: "days",
        },
      };
    } else if (w.source_id === "builtin.checklist") {
      const cfg = (w.config ?? {}) as {
        items?: { id: string; label: string; checked: boolean; meta?: string }[];
      };
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.checklist"),
        icon: w.icon || "check",
        spec: {
          kind: "checklist",
          empty_text: t("widget.checklist.empty"),
          items: Array.isArray(cfg.items) ? cfg.items : [],
        },
      };
    } else if (w.source_id === "builtin.quick_actions") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.quickActions"),
        icon: w.icon || "blocks",
        spec: {
          kind: "actions",
          columns: 2,
          items: [
            { label: t("widget.action.newDoc"), icon: "file-text", command: "new_doc" },
            { label: t("widget.action.newChat"), icon: "message-square", command: "new_chat" },
            { label: t("widget.action.quickCapture"), icon: "plus", command: "quick_capture" },
            { label: t("widget.action.openTables"), icon: "table-2", uri: "fdb://space/tables" },
          ],
        },
      };
    } else if (w.source_id === "builtin.workspace_stats") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.workspaceStats"),
        icon: w.icon || "brain",
        spec: {
          kind: "stat_grid",
          items: [
            { label: t("nav.pages"), value: String(snapshot.docs.length), uri: "fdb://space/pages" },
            { label: t("nav.tables"), value: String(snapshot.tables.length), uri: "fdb://space/tables" },
            { label: t("nav.agent"), value: String(snapshot.conversations.length), uri: "fdb://space/agent" },
            { label: t("notif.needsYou"), value: String(pendingApprovals.length), uri: "fdb://space/agent" },
          ],
        },
      };
    } else if (w.source_id === "builtin.approvals") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.approvals"),
        icon: w.icon || "bell",
        spec: {
          kind: "list",
          empty_text: t("notif.empty"),
          items: pendingApprovals.map((a) => ({
            id: `home-approval-${a.id}`,
            title: a.title,
            subtitle: a.tool_name,
            uri: a.conversation_id ? `fdb://space/agent/${a.conversation_id}` : "fdb://space/agent",
            badge: { label: t("notif.needsYou"), tone: "warning" },
          })),
        },
      };
    } else if (w.source_id.startsWith("table.")) {
      const tableId = String(w.config?.table_id ?? w.source_id.slice(6));
      const tbl = snapshot.tables.find((item) => item.id === tableId);
      const chartType = (w.config?.chart_type as "bar" | "line" | "area" | "donut") ?? "bar";
      if (!tbl) {
        out[w.id] = {
          widget_id: w.id,
          status: "unavailable",
          title: baseTitle,
          icon: "table-2",
          reason: t("widget.state.unavailableDesc"),
        };
      } else {
        const count = tbl.record_count ?? 0;
        out[w.id] = {
          widget_id: w.id,
          status: "ok",
          title: w.title || tbl.name,
          icon: "table-2",
          uri: `fdb://space/tables/${tbl.id}`,
          spec: {
            kind: "chart",
            chart_type: chartType,
            empty_text: t("widget.chart.empty"),
            series: [
              {
                name: tbl.name,
                data:
                  tbl.fields.length > 0
                    ? tbl.fields.slice(0, 5).map((f, idx) => ({
                        x: f.name,
                        y: Math.max(1, count - idx),
                      }))
                    : [{ x: tbl.name, y: count }],
              },
            ],
          },
        };
      }
    } else {
      out[w.id] = {
        widget_id: w.id,
        status: "unavailable",
        title: baseTitle,
        icon: w.icon || "blocks",
        reason: t("widget.state.unavailableDesc"),
      };
    }
  }
  return out;
}
