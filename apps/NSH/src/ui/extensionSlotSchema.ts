/**
 * Canonical 9-slot ADR-0013 / ManifestV3 UI slot registry, backward-compatible legacy alias
 * mapping, and strict declarative UI JSON validator for NSH `ExtensionSlotHost`.
 */
import type { ToneBadgeTone } from "./ToneBadge";
import type { ToneButtonVariant } from "./ToneButton";
import { type NshToneIRDocument, validateNshToneIRDocument } from "./toneIrValidator";

/** Canonical 9 `snake_case` UI slots aligned with `fdbase-ext-schema` / Web / iOS. */
export const EXTENSION_UI_SLOTS = [
  "context_action",
  "file_renderer",
  "table_view",
  "chat_artifact",
  "inspector",
  "standalone_page",
  "home_widget",
  "workspace_node",
  "editor_embed",
] as const;

export type ExtensionSlotId = (typeof EXTENSION_UI_SLOTS)[number];

/** Backward-compatible legacy NSH slot identifiers preserved for existing callers. */
export type LegacyExtensionUiSlotId =
  | "sidebar_panel"
  | "chat_toolbar"
  | "detail_inspector"
  | "settings_section"
  | "command_palette";

export type ExtensionUiSlotId = ExtensionSlotId | LegacyExtensionUiSlotId;

export const LEGACY_EXTENSION_SLOT_ALIASES: Readonly<
  Record<LegacyExtensionUiSlotId, ExtensionSlotId>
> = {
  sidebar_panel: "inspector",
  chat_toolbar: "chat_artifact",
  detail_inspector: "inspector",
  settings_section: "standalone_page",
  command_palette: "context_action",
};

const CANONICAL_SLOT_SET: ReadonlySet<string> = new Set(EXTENSION_UI_SLOTS);

/** Resolves any canonical or legacy NSH slot name to its canonical `ExtensionSlotId` (or `null`). */
export function normalizeExtensionSlotId(raw: string): ExtensionSlotId | null {
  if (CANONICAL_SLOT_SET.has(raw)) {
    return raw as ExtensionSlotId;
  }
  if (raw in LEGACY_EXTENSION_SLOT_ALIASES) {
    return LEGACY_EXTENSION_SLOT_ALIASES[raw as LegacyExtensionUiSlotId];
  }
  return null;
}

export function isCanonicalExtensionSlotId(raw: string): raw is ExtensionSlotId {
  return CANONICAL_SLOT_SET.has(raw);
}

/** Matches a contribution slot against a host mount slot with canonical + legacy alias parity. */
export function matchesExtensionSlot(
  hostSlot: ExtensionUiSlotId,
  contribSlot: ExtensionUiSlotId,
): boolean {
  const hostCanonical = normalizeExtensionSlotId(hostSlot);
  const contribCanonical = normalizeExtensionSlotId(contribSlot);
  if (!hostCanonical || !contribCanonical || hostCanonical !== contribCanonical) {
    return false;
  }
  // Canonical host slots receive both canonical and aliased legacy contributions.
  if (isCanonicalExtensionSlotId(hostSlot)) {
    return true;
  }
  // Legacy host slots receive exact legacy matches and canonical normalized contributions
  // without colliding with sibling legacy aliases (e.g. `sidebar_panel` vs `detail_inspector`).
  return contribSlot === hostSlot || contribSlot === hostCanonical;
}

export type DeclarativeActionType = "command" | "navigate" | "copy" | "emit";

export interface DeclarativeUiAction {
  id: string;
  label: string;
  actionType: DeclarativeActionType;
  command?: string;
  route?: string;
  copyText?: string;
  payload?: Record<string, unknown>;
  variant?: ToneButtonVariant;
  requiresApproval?: boolean;
}

export interface DeclarativeCardNode {
  type: "card";
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: ToneBadgeTone;
  children?: DeclarativeUiNode[];
}

export interface DeclarativeMetricNode {
  type: "metric";
  label: string;
  value: string;
  unit?: string;
  delta?: string;
  deltaTone?: "up" | "down" | "flat";
  hint?: string;
}

export interface DeclarativeListItem {
  id?: string;
  title: string;
  subtitle?: string;
  meta?: string;
  badge?: string;
  badgeTone?: ToneBadgeTone;
  action?: DeclarativeUiAction;
}

export interface DeclarativeListNode {
  type: "list";
  title?: string;
  items: DeclarativeListItem[];
  emptyText?: string;
}

export interface DeclarativeTableColumn {
  key: string;
  label: string;
}

export interface DeclarativeTableNode {
  type: "table";
  title?: string;
  columns: DeclarativeTableColumn[];
  rows: Record<string, string | number | boolean | null>[];
  emptyText?: string;
}

export interface DeclarativeActionBarNode {
  type: "action_bar";
  actions: DeclarativeUiAction[];
  align?: "start" | "end";
}

export interface DeclarativeAlertNode {
  type: "alert";
  title: string;
  message?: string;
  severity?: "info" | "success" | "warning" | "danger";
}

export interface DeclarativeToneIRNode {
  type: "tone_ir";
  document: NshToneIRDocument;
}

export type DeclarativeUiNode =
  | DeclarativeCardNode
  | DeclarativeMetricNode
  | DeclarativeListNode
  | DeclarativeTableNode
  | DeclarativeActionBarNode
  | DeclarativeAlertNode
  | DeclarativeToneIRNode;

export interface ExtensionSlotContribution {
  pluginId: string;
  pluginName: string;
  slot: ExtensionUiSlotId;
  version?: string;
  node: DeclarativeUiNode;
}

export interface ExtensionSlotActionEvent {
  pluginId: string;
  slot: ExtensionUiSlotId;
  action: DeclarativeUiAction;
}

const ALLOWED_NODE_TYPES = new Set<string>([
  "card",
  "metric",
  "list",
  "table",
  "action_bar",
  "alert",
  "tone_ir",
]);

const ALLOWED_ACTION_TYPES = new Set<string>(["command", "navigate", "copy", "emit"]);
const MAX_TREE_DEPTH = 4;
const MAX_TOTAL_NODES = 64;

function isUnsafeScriptString(val: unknown): boolean {
  if (typeof val !== "string") return false;
  const lower = val.trim().toLowerCase();
  return (
    lower.startsWith("javascript:") ||
    lower.startsWith("data:text/html") ||
    lower.includes("<script") ||
    lower.includes("</script>")
  );
}

function sanitizeAction(raw: unknown): DeclarativeUiAction | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const label = typeof obj.label === "string" ? obj.label.trim() : "";
  const actionType = typeof obj.actionType === "string" ? obj.actionType : "";
  if (!id || !label || !ALLOWED_ACTION_TYPES.has(actionType)) return null;
  if (
    isUnsafeScriptString(obj.command) ||
    isUnsafeScriptString(obj.route) ||
    isUnsafeScriptString(obj.copyText)
  ) {
    return null;
  }
  const variant =
    obj.variant === "primary" ||
    obj.variant === "secondary" ||
    obj.variant === "ghost" ||
    obj.variant === "danger"
      ? obj.variant
      : "secondary";
  return {
    id,
    label,
    actionType: actionType as DeclarativeActionType,
    command: typeof obj.command === "string" ? obj.command : undefined,
    route: typeof obj.route === "string" ? obj.route : undefined,
    copyText: typeof obj.copyText === "string" ? obj.copyText : undefined,
    payload:
      obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
        ? (obj.payload as Record<string, unknown>)
        : undefined,
    variant,
    requiresApproval: Boolean(obj.requiresApproval),
  };
}

/**
 * Validates and sanitizes an untrusted declarative UI JSON node.
 * Rejects unknown/script nodes, functions, `javascript:` URIs, or overly deep trees.
 */
export function validateDeclarativeUiNode(
  raw: unknown,
  depth = 0,
  budget: { remaining: number } = { remaining: MAX_TOTAL_NODES },
): DeclarativeUiNode | null {
  if (depth > MAX_TREE_DEPTH || budget.remaining <= 0) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.type === "string" ? obj.type : "";
  if (!ALLOWED_NODE_TYPES.has(kind)) return null;
  for (const key of Object.keys(obj)) {
    const lk = key.toLowerCase();
    if (lk.startsWith("on") || lk === "script" || lk === "html" || lk === "dangerouslysetinnerhtml") {
      return null;
    }
    if (typeof obj[key] === "function") return null;
  }
  budget.remaining -= 1;

  switch (kind) {
    case "card": {
      const title = typeof obj.title === "string" ? obj.title : "";
      if (!title || isUnsafeScriptString(title)) return null;
      const children: DeclarativeUiNode[] = [];
      if (Array.isArray(obj.children)) {
        for (const child of obj.children) {
          const valid = validateDeclarativeUiNode(child, depth + 1, budget);
          if (valid) children.push(valid);
        }
      }
      return {
        type: "card",
        title,
        subtitle: typeof obj.subtitle === "string" ? obj.subtitle : undefined,
        badge: typeof obj.badge === "string" ? obj.badge : undefined,
        badgeTone: (obj.badgeTone as ToneBadgeTone | undefined) ?? "neutral",
        children,
      };
    }
    case "metric": {
      const label = typeof obj.label === "string" ? obj.label : "";
      const value =
        typeof obj.value === "string" || typeof obj.value === "number"
          ? String(obj.value)
          : "";
      if (!label || !value) return null;
      return {
        type: "metric",
        label,
        value,
        unit: typeof obj.unit === "string" ? obj.unit : undefined,
        delta: typeof obj.delta === "string" ? obj.delta : undefined,
        deltaTone:
          obj.deltaTone === "up" || obj.deltaTone === "down" || obj.deltaTone === "flat"
            ? obj.deltaTone
            : "flat",
        hint: typeof obj.hint === "string" ? obj.hint : undefined,
      };
    }
    case "list": {
      const rawItems = Array.isArray(obj.items) ? obj.items : [];
      const items: DeclarativeListItem[] = [];
      for (const it of rawItems.slice(0, 30)) {
        if (!it || typeof it !== "object") continue;
        const rec = it as Record<string, unknown>;
        const title = typeof rec.title === "string" ? rec.title : "";
        if (!title || isUnsafeScriptString(title)) continue;
        items.push({
          id: typeof rec.id === "string" ? rec.id : undefined,
          title,
          subtitle: typeof rec.subtitle === "string" ? rec.subtitle : undefined,
          meta: typeof rec.meta === "string" ? rec.meta : undefined,
          badge: typeof rec.badge === "string" ? rec.badge : undefined,
          badgeTone: (rec.badgeTone as ToneBadgeTone | undefined) ?? "neutral",
          action: rec.action ? sanitizeAction(rec.action) ?? undefined : undefined,
        });
      }
      return {
        type: "list",
        title: typeof obj.title === "string" ? obj.title : undefined,
        items,
        emptyText: typeof obj.emptyText === "string" ? obj.emptyText : undefined,
      };
    }
    case "table": {
      const rawCols = Array.isArray(obj.columns) ? obj.columns : [];
      const columns: DeclarativeTableColumn[] = [];
      for (const c of rawCols.slice(0, 12)) {
        if (!c || typeof c !== "object") continue;
        const col = c as Record<string, unknown>;
        if (typeof col.key === "string" && typeof col.label === "string") {
          columns.push({ key: col.key, label: col.label });
        }
      }
      const rawRows = Array.isArray(obj.rows) ? obj.rows : [];
      const rows: Record<string, string | number | boolean | null>[] = [];
      for (const r of rawRows.slice(0, 50)) {
        if (!r || typeof r !== "object" || Array.isArray(r)) continue;
        const cleanRow: Record<string, string | number | boolean | null> = {};
        for (const col of columns) {
          const v = (r as Record<string, unknown>)[col.key];
          if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            cleanRow[col.key] = v;
          } else {
            cleanRow[col.key] = v === undefined ? null : String(v);
          }
        }
        rows.push(cleanRow);
      }
      return {
        type: "table",
        title: typeof obj.title === "string" ? obj.title : undefined,
        columns,
        rows,
        emptyText: typeof obj.emptyText === "string" ? obj.emptyText : undefined,
      };
    }
    case "action_bar": {
      const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
      const actions: DeclarativeUiAction[] = [];
      for (const a of rawActions.slice(0, 8)) {
        const clean = sanitizeAction(a);
        if (clean) actions.push(clean);
      }
      return {
        type: "action_bar",
        actions,
        align: obj.align === "end" ? "end" : "start",
      };
    }
    case "alert": {
      const title = typeof obj.title === "string" ? obj.title : "";
      if (!title || isUnsafeScriptString(title)) return null;
      const severity =
        obj.severity === "success" ||
        obj.severity === "warning" ||
        obj.severity === "danger" ||
        obj.severity === "info"
          ? obj.severity
          : "info";
      return {
        type: "alert",
        title,
        message: typeof obj.message === "string" ? obj.message : undefined,
        severity,
      };
    }
    case "tone_ir": {
      const check = validateNshToneIRDocument(obj.document);
      if (!check.valid) return null;
      return {
        type: "tone_ir",
        document: obj.document as NshToneIRDocument,
      };
    }
    default:
      return null;
  }
}

export function sanitizeExtensionContributions(
  slot: ExtensionUiSlotId,
  contributions: readonly ExtensionSlotContribution[],
): ExtensionSlotContribution[] {
  const valid: ExtensionSlotContribution[] = [];
  for (const contrib of contributions) {
    if (!matchesExtensionSlot(slot, contrib.slot)) continue;
    const cleanNode = validateDeclarativeUiNode(contrib.node);
    if (!cleanNode) continue;
    valid.push({ ...contrib, node: cleanNode });
  }
  return valid;
}
