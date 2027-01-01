/**
 * Bidirectional Wire Parity adapter between the Rust server Canvas / Resolve DTOs
 * (`fdbase-proto::dto::canvases`, `resolver.rs`, `plugin_resolvers.rs`) and the
 * NSH desktop frontend types (`CanvasRecord`, `CanvasLayout`, `ResolvedWidgetData`,
 * `WidgetPrimitiveSpec`).
 */
import { humanizeBadgeLabel, humanizeSchedule } from "../views/home/formatters";
import type {
  CanvasLayout,
  CanvasRecord,
  CanvasWidgetItem,
  ResolvedWidgetData,
  ResolvedWidgetStatus,
  RouteParams,
  WidgetAccent,
  WidgetAction,
  WidgetAppearance,
  WidgetBadge,
  WidgetCalendarEvent,
  WidgetChartPoint,
  WidgetChartSeries,
  WidgetChecklistItem,
  WidgetDensity,
  WidgetListItem,
  WidgetPrimitiveSpec,
  WidgetSize,
  WidgetStatItem,
  WidgetSurface,
  WorkbenchRoute,
} from "./types";

type JsonObject = Record<string, unknown>;

const VALID_WIDGET_SIZES: ReadonlySet<WidgetSize> = new Set([
  "1x1",
  "2x1",
  "1x2",
  "2x2",
  "4x1",
  "4x2",
]);

const SERVER_WIDGET_SIZES: ReadonlySet<string> = new Set(["1x1", "2x1", "1x2", "2x2", "4x1"]);

const BUILTIN_FRONTEND_TO_SERVER_ALIAS: Readonly<Record<string, string>> = {
  approvals: "pending_approvals",
  workspace_stats: "stat_grid",
  tables_overview: "list",
  calendar_docs: "split",
};

function isObject(val: unknown): val is JsonObject {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function asString(val: unknown): string | undefined {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function asNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizeWidgetSize(raw: unknown): WidgetSize {
  if (typeof raw === "string" && VALID_WIDGET_SIZES.has(raw as WidgetSize)) {
    return raw as WidgetSize;
  }
  return "1x1";
}

function toServerWidgetSize(size: WidgetSize): "1x1" | "2x1" | "1x2" | "2x2" | "4x1" {
  if (size === "4x2") return "4x1";
  if (SERVER_WIDGET_SIZES.has(size)) {
    return size as "1x1" | "2x1" | "1x2" | "2x2" | "4x1";
  }
  return "1x1";
}

function sizeCols(size: "1x1" | "2x1" | "1x2" | "2x2" | "4x1"): number {
  switch (size) {
    case "2x1":
    case "2x2":
      return 2;
    case "4x1":
      return 4;
    default:
      return 1;
  }
}

function normalizeSurface(raw: unknown): WidgetSurface {
  return raw === "inverted" ? "inverted" : "default";
}

function normalizeAccentFromServer(raw: unknown): WidgetAccent | undefined {
  switch (raw) {
    case "brand":
    case "cobalt":
      return "cobalt";
    case "added":
      return "added";
    case "warning":
      return "warning";
    case "destructive":
      return "destructive";
    case "neutral":
      return "neutral";
    default:
      return undefined;
  }
}

function toServerAccent(raw?: WidgetAccent): "neutral" | "brand" | "warning" {
  switch (raw) {
    case "cobalt":
    case "added":
      return "brand";
    case "warning":
    case "destructive":
      return "warning";
    default:
      return "neutral";
  }
}

function normalizeDensityFromServer(raw: unknown): WidgetDensity | undefined {
  if (raw === "comfortable" || raw === "compact") {
    return raw;
  }
  return undefined;
}

function toServerDensity(raw?: WidgetDensity): WidgetDensity {
  return raw === "compact" ? "compact" : "comfortable";
}

function normalizeAppearanceFromServer(raw: unknown): WidgetAppearance | undefined {
  if (!isObject(raw)) return undefined;
  const surface = normalizeSurface(raw.surface);
  const accent = normalizeAccentFromServer(raw.accent);
  const density = normalizeDensityFromServer(raw.density);
  return {
    surface,
    ...(accent ? { accent } : {}),
    ...(density ? { density } : {}),
  };
}

/**
 * Derives frontend `source_id` from server `(provider, widget_type)`:
 * - `provider = "core.<mod>"`, `widget_type = "<wt>"` -> `core.<mod>.<wt>`
 * - `provider = "builtin"`, `widget_type = "<wt>"` -> `builtin.<wt>`
 * - external `provider = "<plugin_id>"`, `widget_type = "<wt>"` -> `<plugin_id>:<wt>`
 */
export function serverWidgetToSourceId(provider: string, widgetType: string): string {
  const cleanProvider = provider.trim();
  const cleanType = widgetType.trim();
  if (!cleanProvider || cleanProvider === "builtin") {
    return `builtin.${cleanType || "list"}`;
  }
  if (cleanProvider.startsWith("core.")) {
    return `${cleanProvider}.${cleanType}`;
  }
  return `${cleanProvider}:${cleanType}`;
}

/**
 * Maps frontend `source_id` (and optional `config`) to server `(provider, widget_type)`.
 */
export function sourceIdToServerWidget(
  sourceId: string,
  config?: Record<string, unknown>,
): { provider: string; widget_type: string; config: Record<string, unknown> } {
  const nextConfig: Record<string, unknown> = isObject(config) ? { ...config } : {};
  const raw = sourceId.trim();

  if (raw.startsWith("core.")) {
    const parts = raw.split(".");
    if (parts.length >= 3) {
      return {
        provider: parts.slice(0, 2).join("."),
        widget_type: parts.slice(2).join("."),
        config: nextConfig,
      };
    }
  }

  if (raw.startsWith("builtin.")) {
    const suffix = raw.slice("builtin.".length);
    const mapped = BUILTIN_FRONTEND_TO_SERVER_ALIAS[suffix] ?? (suffix || "list");
    return {
      provider: "builtin",
      widget_type: mapped,
      config: nextConfig,
    };
  }

  if (raw.startsWith("table.")) {
    const tableId = raw.slice("table.".length);
    if (tableId && !nextConfig.table_id) {
      nextConfig.table_id = tableId;
    }
    return {
      provider: "builtin",
      widget_type: inferTableWidgetType(nextConfig),
      config: nextConfig,
    };
  }

  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0 && colonIdx < raw.length - 1) {
    return {
      provider: raw.slice(0, colonIdx),
      widget_type: raw.slice(colonIdx + 1),
      config: nextConfig,
    };
  }

  if (asString(nextConfig.table_id)) {
    return {
      provider: "builtin",
      widget_type: inferTableWidgetType(nextConfig),
      config: nextConfig,
    };
  }

  return {
    provider: "builtin",
    widget_type: BUILTIN_FRONTEND_TO_SERVER_ALIAS[raw] ?? (raw || "list"),
    config: nextConfig,
  };
}

function inferTableWidgetType(config: Record<string, unknown>): "table_chart" | "table_metric" | "table_list" {
  const explicit = asString(config.widget_type);
  if (explicit === "table_chart" || explicit === "table_metric" || explicit === "table_list") {
    return explicit;
  }
  const mode = asString(config.display_mode ?? config.mode);
  if (mode === "list") return "table_list";
  if (mode === "metric" || mode === "stat") return "table_metric";
  if (!config.chart_type && !config.group_by && config.agg_op) {
    return "table_metric";
  }
  return "table_chart";
}

function sanitizeWidgetId(rawId: string, fallbackIndex: number): string {
  const cleaned = rawId.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : `w_${fallbackIndex}`;
}

function normalizeServerWidgetItem(raw: unknown, idx: number): CanvasWidgetItem {
  const obj = isObject(raw) ? raw : {};
  const id = asString(obj.id) ?? `w_${idx}`;
  const provider = asString(obj.provider) ?? "builtin";
  const widgetType = asString(obj.widget_type) ?? "list";
  const sourceId = asString(obj.source_id) ?? serverWidgetToSourceId(provider, widgetType);

  const pos = isObject(obj.pos) ? obj.pos : undefined;
  const x = Math.max(0, Math.round(asNumber(obj.x ?? pos?.col) ?? 0));
  const y = Math.max(0, Math.round(asNumber(obj.y ?? pos?.row) ?? 0));

  const supportedSizes = Array.isArray(obj.supported_sizes)
    ? obj.supported_sizes
        .filter((s): s is WidgetSize => typeof s === "string" && VALID_WIDGET_SIZES.has(s as WidgetSize))
    : undefined;

  return {
    id,
    source_id: sourceId,
    title: asString(obj.title),
    icon: asString(obj.icon),
    size: normalizeWidgetSize(obj.size),
    ...(supportedSizes && supportedSizes.length > 0 ? { supported_sizes: supportedSizes } : {}),
    x,
    y,
    appearance: normalizeAppearanceFromServer(obj.appearance),
    config: isObject(obj.config) ? obj.config : undefined,
    uri: asString(obj.uri ?? obj.href),
  };
}

/**
 * Normalizes a server `CanvasSummary` (or already-normalized `CanvasRecord`) into the
 * NSH frontend `CanvasRecord` shape.
 */
export function normalizeServerCanvasRecord(raw: unknown): CanvasRecord {
  const obj = isObject(raw) ? raw : {};
  const rawLayout = isObject(obj.layout) ? obj.layout : {};
  const rawWidgets = Array.isArray(rawLayout.widgets) ? rawLayout.widgets : [];

  const layout: CanvasLayout = {
    version: Math.max(1, Math.round(asNumber(rawLayout.version ?? rawLayout.schema_version) ?? 1)),
    columns: Math.max(1, Math.round(asNumber(rawLayout.columns) ?? 4)),
    widgets: rawWidgets.map((w, idx) => normalizeServerWidgetItem(w, idx)),
  };

  const isDefault =
    typeof obj.is_default === "boolean"
      ? obj.is_default
      : typeof obj.is_personal_override === "boolean"
        ? !obj.is_personal_override
        : undefined;

  return {
    id: String(obj.id ?? ""),
    space_id: String(obj.space_id ?? ""),
    scope_type: String(obj.scope_type ?? "home"),
    title: String(obj.title ?? ""),
    layout,
    revision: Math.max(1, Math.round(asNumber(obj.revision) ?? 1)),
    ...(isDefault !== undefined ? { is_default: isDefault } : {}),
    updated_at: String(obj.updated_at ?? obj.created_at ?? new Date().toISOString()),
  };
}

/**
 * Converts a frontend `CanvasLayout` into the exact Rust server `CanvasLayout` wire format
 * expected by `PUT /api/v1/canvases/{id}` and `POST /api/v1/canvases/{id}/resolve`.
 */
export function toServerCanvasLayout(layout: CanvasLayout): Record<string, unknown> {
  const columns = 4;
  return {
    schema_version: 1,
    columns,
    widgets: (layout.widgets ?? []).map((w, idx) => {
      const { provider, widget_type, config } = sourceIdToServerWidget(w.source_id, w.config);
      const serverSize = toServerWidgetSize(w.size);
      const maxCol = Math.max(0, columns - sizeCols(serverSize));
      const col = Math.max(0, Math.min(Math.round(w.x ?? 0), maxCol));
      const row = Math.max(0, Math.round(w.y ?? 0));
      const title = (w.title?.trim() || w.source_id || w.id || "Widget").slice(0, 120);

      return {
        id: sanitizeWidgetId(w.id, idx),
        provider,
        widget_type,
        size: serverSize,
        pos: { col, row },
        title,
        appearance: {
          surface: normalizeSurface(w.appearance?.surface),
          accent: toServerAccent(w.appearance?.accent),
          density: toServerDensity(w.appearance?.density),
        },
        config,
        spec: null,
      };
    }),
  };
}

function normalizeChartType(raw: unknown): "bar" | "line" | "area" | "donut" {
  switch (raw) {
    case "line":
    case "area":
    case "donut":
    case "bar":
      return raw;
    case "pie":
      return "donut";
    default:
      return "bar";
  }
}

function normalizeBadge(raw: unknown): WidgetBadge | undefined {
  if (typeof raw === "string") {
    const label = raw.trim();
    return label ? humanizeBadgeLabel(label) : undefined;
  }
  if (isObject(raw)) {
    const label = asString(raw.label);
    if (!label) return undefined;
    const humanized = humanizeBadgeLabel(label);
    const toneRaw = asString(raw.tone);
    const tone: WidgetBadge["tone"] =
      toneRaw === "accent" ||
      toneRaw === "success" ||
      toneRaw === "warning" ||
      toneRaw === "danger" ||
      toneRaw === "neutral"
        ? toneRaw
        : humanized.tone ?? "neutral";
    return { label: humanized.label, tone };
  }
  return undefined;
}

function inferActionIcon(id?: string, uri?: string): string | undefined {
  const key = (id ?? "").toLowerCase();
  if (key.includes("chat") || uri?.includes("/chat")) return "message-square";
  if (key.includes("doc") || uri?.includes("/kb")) return "file-text";
  if (key.includes("table") || uri?.includes("/tables")) return "table-2";
  if (key.includes("bot") || uri?.includes("/bots")) return "users";
  return undefined;
}

function parseSplitRatio(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1 ? Math.min(0.75, raw / 100) : raw;
  }
  if (typeof raw === "string") {
    const ratioMatch = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(raw);
    if (ratioMatch) {
      const a = Number(ratioMatch[1]);
      const b = Number(ratioMatch[2]);
      if (a > 0 && b > 0) return a / (a + b);
    }
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed > 1 ? Math.min(0.75, parsed / 100) : parsed;
    }
  }
  return 0.5;
}

function normalizeTableRecordToListItem(
  rec: unknown,
  idx: number,
  tableId?: string,
): WidgetListItem {
  const obj = isObject(rec) ? rec : {};
  const id = asString(obj.id) ?? `rec-${idx}`;
  const data = isObject(obj.data) ? obj.data : isObject(obj.cells) ? obj.cells : {};
  const preferredKeys = ["title", "name", "标题", "名称", "subject"];
  let title = asString(obj.title);
  let titleKey: string | undefined;

  if (!title) {
    for (const key of preferredKeys) {
      const v = data[key];
      if (typeof v === "string" && v.trim()) {
        title = v.trim();
        titleKey = key;
        break;
      }
    }
  }

  const entries = Object.entries(data).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "");
  if (!title && entries.length > 0) {
    titleKey = entries[0][0];
    title = String(entries[0][1]).trim();
  }
  if (!title) {
    title = id;
  }

  let subtitle: string | undefined;
  for (const [k, v] of entries) {
    if (k === titleKey) continue;
    const text = Array.isArray(v) ? v.join(", ") : String(v).trim();
    if (text) {
      subtitle = text;
      break;
    }
  }

  const uri =
    asString(obj.uri ?? obj.href) ?? (tableId ? `fdb://space/tables/${tableId}` : undefined);

  return {
    id,
    title,
    subtitle,
    meta: asString(obj.meta ?? obj.updated_at ?? obj.created_at),
    uri,
  };
}

function normalizeChartSeries(obj: JsonObject): WidgetChartSeries[] {
  // 1. Existing `series` array (supporting both `{ name, data }` and `{ label, points }`)
  if (Array.isArray(obj.series)) {
    const out: WidgetChartSeries[] = [];
    for (const entry of obj.series) {
      if (!isObject(entry)) continue;
      const rawPoints = Array.isArray(entry.data)
        ? entry.data
        : Array.isArray(entry.points)
          ? entry.points
          : [];
      const data: WidgetChartPoint[] = rawPoints
        .filter(isObject)
        .map((pt) => ({
          x: String(pt.x ?? pt.label ?? ""),
          y: asNumber(pt.y ?? pt.value) ?? 0,
        }));
      out.push({
        name: asString(entry.name ?? entry.label) ?? "Series",
        color: asString(entry.color),
        data,
      });
    }
    return out;
  }

  // 2. Server `team_usage` shape: `{ kind: "bar", points: [{ x, y }] }`
  if (Array.isArray(obj.points)) {
    const data: WidgetChartPoint[] = obj.points
      .filter(isObject)
      .map((pt) => ({
        x: String(pt.x ?? pt.label ?? ""),
        y: asNumber(pt.y ?? pt.value) ?? 0,
      }));
    return [
      {
        name: asString(obj.label ?? obj.table_name) ?? "Value",
        data,
      },
    ];
  }

  // 3. Server `table_chart` shape: `{ rows: [{ group, metrics: { ... } }], table_name }`
  if (Array.isArray(obj.rows)) {
    const rows = obj.rows.filter(isObject);
    const metricKeys: string[] = [];
    for (const row of rows) {
      if (isObject(row.metrics)) {
        for (const k of Object.keys(row.metrics)) {
          if (!metricKeys.includes(k)) metricKeys.push(k);
        }
      }
    }
    if (metricKeys.length === 0) return [];
    return metricKeys.map((key) => ({
      name: key,
      data: rows.map((row) => ({
        x: String(row.group ?? ""),
        y: isObject(row.metrics) ? (asNumber(row.metrics[key]) ?? 0) : 0,
      })),
    }));
  }

  return [];
}

/**
 * Recursively normalizes a server `spec` payload (`{ primitive: "..." }`) or an
 * already-normalized frontend `WidgetPrimitiveSpec` (`{ kind: "..." }`) into a
 * lossless `WidgetPrimitiveSpec` consumable by `WidgetPrimitives.tsx`.
 */
export function normalizeServerPrimitiveSpec(
  raw: unknown,
  fallbackConfig?: Record<string, unknown>,
): WidgetPrimitiveSpec | undefined {
  if (!isObject(raw)) return undefined;
  const kind = asString(raw.primitive ?? raw.kind);
  if (!kind) return undefined;

  switch (kind) {
    case "stat": {
      let value: string | undefined;
      let inferredLabel: string | undefined;

      if (raw.value !== undefined && raw.value !== null) {
        value = String(raw.value);
      } else if (Array.isArray(raw.rows) && raw.rows.length > 0) {
        const firstRow = raw.rows[0];
        if (isObject(firstRow) && isObject(firstRow.metrics)) {
          const metricEntries = Object.entries(firstRow.metrics);
          if (metricEntries.length > 0) {
            inferredLabel = metricEntries[0][0];
            value = String(metricEntries[0][1] ?? 0);
          }
        }
      }
      if (value === undefined) {
        value = String(asNumber(raw.total_groups) ?? 0);
      }

      const tableName = asString(raw.table_name);
      const label = asString(raw.label) ?? inferredLabel ?? tableName;
      const hint =
        asString(raw.hint) ?? (tableName && label !== tableName ? tableName : undefined);
      const tableId = asString(raw.table_id);
      const uri =
        asString(raw.uri ?? raw.href) ?? (tableId ? `fdb://space/tables/${tableId}` : undefined);
      const deltaTone = raw.delta_tone;
      const sparkline = Array.isArray(raw.sparkline)
        ? raw.sparkline.map((v) => asNumber(v) ?? 0)
        : undefined;

      return {
        kind: "stat",
        value,
        unit: asString(raw.unit),
        label,
        delta: asString(raw.delta),
        delta_tone:
          deltaTone === "up" || deltaTone === "down" || deltaTone === "flat"
            ? deltaTone
            : undefined,
        sparkline,
        hint,
        uri,
      };
    }

    case "stat_grid": {
      const rawItems = Array.isArray(raw.items) ? raw.items : [];
      const items: WidgetStatItem[] = rawItems.filter(isObject).map((it) => {
        const dt = it.delta_tone;
        return {
          label: String(it.label ?? ""),
          value: String(it.value ?? ""),
          delta: asString(it.delta),
          delta_tone: dt === "up" || dt === "down" || dt === "flat" ? dt : undefined,
          hint: asString(it.hint),
          uri: asString(it.uri ?? it.href),
        };
      });
      return { kind: "stat_grid", items };
    }

    case "countdown": {
      const unitRaw = raw.unit ?? fallbackConfig?.unit;
      const unit =
        unitRaw === "days" || unitRaw === "hours" || unitRaw === "auto" ? unitRaw : "auto";
      return {
        kind: "countdown",
        label: String(raw.label ?? fallbackConfig?.label ?? ""),
        target_at: String(raw.target_at ?? raw.target ?? fallbackConfig?.target_at ?? ""),
        sublabel: asString(raw.sublabel ?? fallbackConfig?.sublabel),
        unit,
        uri: asString(raw.uri ?? raw.href),
      };
    }

    case "progress": {
      const current = asNumber(raw.current ?? raw.value) ?? 0;
      const total = asNumber(raw.total ?? raw.target) ?? 0;
      const segments = Array.isArray(raw.segments) ? raw.segments.filter(isObject) : [];
      const label =
        asString(raw.label) ??
        (segments.length === 1 ? asString(segments[0].label) : undefined) ??
        asString(fallbackConfig?.label) ??
        "进度";
      return {
        kind: "progress",
        label,
        current,
        total,
        unit: asString(raw.unit),
        variant: raw.variant === "ring" ? "ring" : "bar",
        caption: asString(raw.caption),
        uri: asString(raw.uri ?? raw.href),
      };
    }

    case "chart": {
      const chartType = normalizeChartType(
        raw.chart_type ?? raw.kind ?? fallbackConfig?.chart_type,
      );
      const series = normalizeChartSeries(raw);
      return {
        kind: "chart",
        chart_type: chartType,
        series,
        x_label: asString(raw.x_label),
        y_label: asString(raw.y_label),
        empty_text: asString(raw.empty_text),
      };
    }

    case "calendar": {
      let events: WidgetCalendarEvent[] = [];
      if (Array.isArray(raw.events)) {
        events = raw.events.filter(isObject).map((ev) => ({
          date: String(ev.date ?? ""),
          title: String(ev.title ?? ""),
          time: asString(ev.time),
          uri: asString(ev.uri ?? ev.href),
        }));
      } else if (Array.isArray(raw.markers)) {
        events = raw.markers.filter(isObject).map((m) => {
          const count = asNumber(m.count);
          return {
            date: String(m.date ?? ""),
            title:
              asString(m.title ?? m.label) ??
              (count !== undefined ? `${count} 项日程` : "日程"),
            time: asString(m.time),
            uri: asString(m.uri ?? m.href),
          };
        });
      }
      return {
        kind: "calendar",
        selected_date: asString(raw.selected_date),
        month: asString(raw.month),
        events,
      };
    }

    case "list": {
      let items: WidgetListItem[] = [];
      if (Array.isArray(raw.items)) {
        const parentTableId = asString(raw.table_id);
        items = raw.items.filter(isObject).map((it) => {
          const rawSubtitle = asString(it.subtitle);
          const rawMeta = asString(it.meta ?? it.updated_at);
          return {
            id: asString(it.id),
            title: String(it.title ?? it.label ?? ""),
            subtitle: rawSubtitle ? humanizeSchedule(rawSubtitle) : undefined,
            meta: rawMeta ? humanizeSchedule(rawMeta) : undefined,
            uri:
              asString(it.uri ?? it.href) ??
              (parentTableId ? `fdb://space/tables/${parentTableId}` : undefined),
            icon: asString(it.icon),
            badge: normalizeBadge(it.badge),
            checked: typeof it.checked === "boolean" ? it.checked : undefined,
          };
        });
      } else if (Array.isArray(raw.records)) {
        const tableId = asString(raw.table_id);
        items = raw.records.map((rec, idx) => normalizeTableRecordToListItem(rec, idx, tableId));
      }
      return {
        kind: "list",
        items,
        empty_text: asString(raw.empty_text),
        max_items: asNumber(raw.max_items),
      };
    }

    case "checklist": {
      const rawItems = Array.isArray(raw.items) ? raw.items : [];
      const items: WidgetChecklistItem[] = rawItems.filter(isObject).map((it, idx) => ({
        id: asString(it.id) ?? `item-${idx}`,
        label: String(it.label ?? it.title ?? it.text ?? ""),
        checked: Boolean(it.checked ?? it.done ?? false),
        meta: asString(it.meta),
        uri: asString(it.uri ?? it.href),
      }));
      const rawAllowAdd = raw.allow_add ?? raw.allowAdd;
      const allow_add = typeof rawAllowAdd === "boolean" ? rawAllowAdd : undefined;
      return {
        kind: "checklist",
        items,
        ...(allow_add !== undefined ? { allow_add } : {}),
        empty_text: asString(raw.empty_text),
      };
    }

    case "quick_input": {
      return {
        kind: "quick_input",
        placeholder: asString(raw.placeholder ?? fallbackConfig?.placeholder),
        submit_label: asString(
          raw.submit_label ??
            raw.submitLabel ??
            fallbackConfig?.submit_label ??
            fallbackConfig?.submitLabel,
        ),
        submit_command: asString(
          raw.submit_command ??
            raw.submitCommand ??
            fallbackConfig?.submit_command ??
            fallbackConfig?.submitCommand,
        ),
        hint: asString(raw.hint ?? fallbackConfig?.hint),
      };
    }

    case "mini_table": {
      const columns: string[] = Array.isArray(raw.columns)
        ? raw.columns
            .map((col) => asString(col))
            .filter((col): col is string => col !== undefined)
        : [];
      const rows: Record<string, string>[] = Array.isArray(raw.rows)
        ? raw.rows.filter(isObject).map((row) => {
            const normalizedRow: Record<string, string> = {};
            for (const [key, value] of Object.entries(row)) {
              if (value === null || value === undefined) {
                normalizedRow[key] = "";
              } else if (Array.isArray(value)) {
                normalizedRow[key] = value
                  .filter((item) => item !== null && item !== undefined)
                  .map((item) => String(item))
                  .join(", ");
              } else {
                normalizedRow[key] = String(value);
              }
            }
            return normalizedRow;
          })
        : [];
      return {
        kind: "mini_table",
        columns,
        rows,
        empty_text: asString(raw.empty_text ?? raw.emptyText),
      };
    }

    case "timeline": {
      const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
      const nodes = rawNodes.filter(isObject).map((node) => {
        const rawStatus = node.status;
        const status: "done" | "active" | "pending" | "warning" | undefined =
          rawStatus === "done" ||
          rawStatus === "active" ||
          rawStatus === "pending" ||
          rawStatus === "warning"
            ? rawStatus
            : undefined;
        return {
          id: asString(node.id),
          time: String(node.time ?? ""),
          title: String(node.title ?? node.label ?? ""),
          subtitle: asString(node.subtitle),
          status,
          uri: asString(node.uri ?? node.href),
        };
      });
      return {
        kind: "timeline",
        nodes,
        empty_text: asString(raw.empty_text ?? raw.emptyText),
      };
    }

    case "actions": {
      const rawActions = Array.isArray(raw.items)
        ? raw.items
        : Array.isArray(raw.actions)
          ? raw.actions
          : [];
      const items: WidgetAction[] = rawActions.filter(isObject).map((a) => {
        const id = asString(a.id);
        const uri = asString(a.uri ?? a.href);
        return {
          label: String(a.label ?? a.title ?? id ?? ""),
          icon: asString(a.icon) ?? inferActionIcon(id, uri),
          uri,
          command: asString(a.command),
        };
      });
      return {
        kind: "actions",
        items,
        columns: asNumber(raw.columns),
      };
    }

    case "markdown": {
      return {
        kind: "markdown",
        content: String(raw.content ?? raw.markdown ?? raw.text ?? fallbackConfig?.content ?? ""),
      };
    }

    case "split": {
      const left = normalizeServerPrimitiveSpec(raw.left, fallbackConfig);
      const right = normalizeServerPrimitiveSpec(raw.right, fallbackConfig);
      if (!left || !right) return undefined;
      return {
        kind: "split",
        ratio: parseSplitRatio(raw.ratio),
        left,
        right,
      };
    }

    case "tabs": {
      const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
      const tabs: { id: string; label: string; content: WidgetPrimitiveSpec }[] = [];
      rawTabs.forEach((entry, idx) => {
        if (!isObject(entry)) return;
        const content = normalizeServerPrimitiveSpec(
          entry.content ?? entry.spec,
          fallbackConfig,
        );
        if (!content) return;
        tabs.push({
          id: asString(entry.id) ?? `tab-${idx}`,
          label: String(entry.label ?? entry.title ?? `Tab ${idx + 1}`),
          content,
        });
      });
      return {
        kind: "tabs",
        default_tab: asString(raw.default_tab) ?? tabs[0]?.id,
        tabs,
      };
    }

    default:
      return undefined;
  }
}

function normalizeStatus(raw: unknown): ResolvedWidgetStatus {
  if (raw === "ok" || raw === "locked" || raw === "unavailable" || raw === "error") {
    return raw;
  }
  return "error";
}

/**
 * Normalizes a server `ResolvedWidget` item into the NSH frontend `ResolvedWidgetData` shape,
 * preserving both `reason` and `error` and recursively normalizing `spec`.
 */
export function normalizeServerResolvedWidget(
  raw: unknown,
  fallbackConfig?: Record<string, unknown>,
): ResolvedWidgetData {
  const obj = isObject(raw) ? raw : {};
  const status = normalizeStatus(obj.status);
  const reason = asString(obj.reason);
  const error = asString(obj.error) ?? (status === "error" ? reason : undefined);
  const spec =
    obj.spec !== undefined && obj.spec !== null
      ? (normalizeServerPrimitiveSpec(obj.spec, fallbackConfig) ?? null)
      : null;

  const specTableId = isObject(obj.spec) ? asString(obj.spec.table_id) : undefined;
  const uri =
    asString(obj.uri ?? obj.href) ??
    (specTableId ? `fdb://space/tables/${specTableId}` : undefined);

  return {
    widget_id: String(obj.widget_id ?? ""),
    status,
    title: String(obj.title ?? ""),
    icon: asString(obj.icon),
    spec,
    reason: reason ?? error,
    error,
    uri,
  };
}

export type PluginFallbackSection = "calendar" | "meetings" | "projects";

export interface ResolvedDeepLink {
  route: WorkbenchRoute;
  params: RouteParams;
  /** Set when target belongs to a plugin module without a dedicated standalone NSH view. */
  pluginSection?: PluginFallbackSection;
  /** Extracted entity ID (pageId / conversationId / tableId / botId / plugin item ID). */
  targetId?: string;
}

function parseQueryParams(queryStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!queryStr) return out;
  for (const pair of queryStr.split("&")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = decodeURIComponent(pair.slice(0, eq).trim());
    const val = decodeURIComponent(pair.slice(eq + 1).trim());
    if (key && val) out[key] = val;
  }
  return out;
}

/**
 * Parses a widget deep-link URI (`fdb://...` or `/spaces/{id}/...`) or command
 * into an exact navigable `(route, params)` pair without dropping entity IDs.
 */
export function resolveWidgetDeepLink(
  uri?: string,
  command?: string,
): ResolvedDeepLink | null {
  if (command) {
    switch (command.trim()) {
      case "new_chat":
        return { route: "agent", params: {} };
      case "new_bot":
        return { route: "bots", params: { openCreateBot: true } };
      case "new_doc":
        return { route: "pages", params: { workspaceKind: "page" } };
      case "open_tables":
        return { route: "tables", params: { workspaceKind: "table" } };
      default:
        break;
    }
  }

  const raw = uri?.trim();
  if (!raw) return null;

  const [withoutHash, hashAnchor] = raw.split("#", 2);
  const [rawPath, queryStr] = withoutHash.split("?", 2);
  const query = parseQueryParams(queryStr ?? "");

  const clean = rawPath
    .replace(/^fdb:\/\/[^/]+\//i, "")
    .replace(/^\/?spaces\/[^/]+\//i, "")
    .replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  const section = (parts[0] ?? "").toLowerCase();

  const extractId = (nestedSubpaths: readonly string[] = []): string | undefined => {
    if (parts.length >= 3 && nestedSubpaths.includes(parts[1].toLowerCase())) {
      return decodeURIComponent(parts[2]);
    }
    if (parts.length >= 2 && !nestedSubpaths.includes(parts[1].toLowerCase())) {
      return decodeURIComponent(parts[1]);
    }
    return undefined;
  };

  switch (section) {
    case "kb":
    case "pages":
    case "documents":
    case "docs":
    case "workspace": {
      const pageId = extractId(["documents", "pages"]) ?? query.pageId ?? query.docId;
      const params: RouteParams = { workspaceKind: "page" };
      if (pageId) params.pageId = pageId;
      if (hashAnchor) params.anchor = hashAnchor;
      return { route: "pages", params, targetId: pageId };
    }

    case "chat":
    case "agent":
    case "conversations":
    case "threads": {
      const conversationId =
        extractId(["conversations", "threads"]) ?? query.conversationId ?? query.threadId;
      const params: RouteParams = {};
      if (conversationId) params.conversationId = conversationId;
      if (hashAnchor) params.anchor = hashAnchor;
      return { route: "agent", params, targetId: conversationId };
    }

    case "tables":
    case "table":
    case "charts": {
      const tableId = extractId(["views", "charts"]) ?? query.tableId;
      const params: RouteParams = { workspaceKind: "table" };
      if (tableId) params.tableId = tableId;
      if (hashAnchor) params.anchor = hashAnchor;
      return { route: "tables", params, targetId: tableId };
    }

    case "files":
    case "file": {
      const fileId = extractId() ?? query.fileId;
      const params: RouteParams = { workspaceKind: "file" };
      if (fileId) params.fileId = fileId;
      return { route: "files", params, targetId: fileId };
    }

    case "bots":
    case "bot":
    case "triggers":
    case "schedules": {
      const botId = extractId(["triggers", "tasks"]) ?? query.botId;
      const params: RouteParams = {};
      if (botId) params.botId = botId;
      if (hashAnchor) params.anchor = hashAnchor;
      return { route: "bots", params, targetId: botId };
    }

    case "memory":
    case "memories": {
      const memId = extractId() ?? query.memoryId;
      const params: RouteParams = {};
      if (memId) params.anchor = memId;
      else if (hashAnchor) params.anchor = hashAnchor;
      return { route: "memory", params, targetId: memId };
    }

    case "calendar": {
      const itemId = extractId(["event", "events"]) ?? query.eventId;
      const params: RouteParams = {};
      if (itemId) params.eventId = itemId;
      if (hashAnchor) params.anchor = hashAnchor;
      return { route: "calendar", params, targetId: itemId };
    }

    case "meetings": {
      const meetingId = extractId() ?? query.meetingId;
      const params: RouteParams = {
        workspaceKind: "page",
        anchor: meetingId ? `meetings/${meetingId}` : "meetings",
      };
      if (meetingId) params.pageId = meetingId;
      return { route: "pages", params, pluginSection: "meetings", targetId: meetingId };
    }

    case "workflows":
    case "workflow": {
      const runId = extractId(["runs"]) ?? query.runId;
      const params: RouteParams = { ...(runId ? { runId } : {}), ...(query.workflowId ? { workflowId: query.workflowId } : {}), ...(hashAnchor ? { anchor: hashAnchor } : {}) };
      return { route: "workflows", params, targetId: runId ?? query.workflowId };
    }

    case "projects": {
      const projectId = extractId() ?? query.projectId;
      const params: RouteParams = {
        workspaceKind: "table",
        anchor: projectId ? `projects/${projectId}` : "projects",
      };
      if (projectId) params.tableId = projectId;
      return { route: "tables", params, pluginSection: "projects", targetId: projectId };
    }

    case "plugins":
    case "approvals": {
      const targetId = extractId();
      const anchor = targetId ? `${section}/${targetId}` : section;
      return { route: "plugins", params: { anchor }, targetId };
    }

    case "settings":
    case "usage": {
      return {
        route: "settings",
        params: section === "usage" ? { anchor: "usage" } : {},
      };
    }

    default:
      return { route: "home", params: {} };
  }
}
