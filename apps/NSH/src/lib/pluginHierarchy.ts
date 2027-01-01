/**
 * Two-layer microkernel parent-child plugin hierarchy helpers (ADR-0008 §2).
 *
 * Enforces strict depth <= 2, bidirectional legacy ID alias normalization
 * (`core.agent` <-> `core.chat`, `core.agent.bots` <-> `core.bots`,
 * `core.agent.workflows` <-> `core.workflows`), and cascaded
 * `effective_enabled = parent.effective_enabled && self_enabled` while
 * preserving each child's own `self_enabled` preference.
 */
import type { StorePluginItem } from "./pluginCatalog";
import type { PluginItem } from "./types";

/** Canonical parent container mapping for built-in Core child plugins. */
export const CORE_CHILD_PARENT_MAP: Readonly<Record<string, string>> = Object.freeze({
  "core.tables": "core.workspace",
  "core.meetings": "core.workspace",
  "core.calendar": "core.workspace",
  "core.bots": "core.chat",
  "core.agent.bots": "core.chat",
  "core.workflows": "core.chat",
  "core.agent.workflows": "core.chat",
  "core.agent.harness": "core.chat",
});

/** Canonical parent IDs in display order. */
export const CORE_PARENT_ORDER: readonly string[] = ["core.chat", "core.workspace"] as const;

/** Bidirectional alias table so legacy and ADR-0008 plugin IDs interoperate seamlessly. */
const ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["core.chat", "core.agent", "chat", "agent"],
  ["core.bots", "core.agent.bots", "bots"],
  ["core.workflows", "core.agent.workflows", "workflows"],
  ["core.agent.harness", "harness"],
  ["core.workspace", "workspace"],
  ["core.tables", "tables"],
  ["core.meetings", "meetings"],
  ["core.calendar", "calendar"],
];

const CANONICAL_BY_ALIAS = new Map<string, string>();
const ALIASES_BY_CANONICAL = new Map<string, readonly string[]>();

for (const group of ALIAS_GROUPS) {
  const canonical = group[0];
  ALIASES_BY_CANONICAL.set(canonical, group);
  for (const id of group) {
    CANONICAL_BY_ALIAS.set(id, canonical);
  }
}

/** Normalizes any plugin ID (including legacy or `core.agent.*` aliases) to a canonical key. */
export function normalizePluginAlias(pluginId?: string | null): string {
  const raw = (pluginId ?? "").trim().toLowerCase();
  if (!raw) return "";
  return CANONICAL_BY_ALIAS.get(raw) ?? raw;
}

/** Returns all known alias IDs matching the given plugin ID. */
export function getPluginAliases(pluginId: string): readonly string[] {
  const canonical = normalizePluginAlias(pluginId);
  return ALIASES_BY_CANONICAL.get(canonical) ?? (canonical ? [canonical] : []);
}

/** Returns true when two plugin IDs refer to the same logical plugin (via alias normalization). */
export function isSamePluginId(a?: string | null, b?: string | null): boolean {
  const na = normalizePluginAlias(a);
  const nb = normalizePluginAlias(b);
  return Boolean(na && nb && na === nb);
}

/** Resolves the canonical parent ID for a plugin (strictly depth <= 2; never returns a grandchild). */
export function resolvePluginParentId(
  pluginId: string,
  declaredParentId?: string | null,
): string | null {
  const canonicalSelf = normalizePluginAlias(pluginId);
  if (!canonicalSelf) return null;

  const candidate = declaredParentId
    ? normalizePluginAlias(declaredParentId)
    : CORE_CHILD_PARENT_MAP[canonicalSelf] ?? null;

  if (!candidate || candidate === canonicalSelf) return null;
  // Reject depth > 2 (a parent cannot itself be a child)
  if (CORE_CHILD_PARENT_MAP[candidate]) return null;
  return candidate;
}

/** Returns true if `pluginId` is a known parent container (`core.chat`/`core.agent` or `core.workspace`). */
export function isParentContainerPlugin(pluginId: string): boolean {
  const canonical = normalizePluginAlias(pluginId);
  return canonical === "core.chat" || canonical === "core.workspace";
}

/** Returns canonical child IDs belonging to a parent container. */
export function getChildPluginIdsForParent(parentId: string): string[] {
  const canonicalParent = normalizePluginAlias(parentId);
  if (!canonicalParent) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [child, parent] of Object.entries(CORE_CHILD_PARENT_MAP)) {
    const canonicalChild = normalizePluginAlias(child);
    if (normalizePluginAlias(parent) === canonicalParent && !seen.has(canonicalChild)) {
      seen.add(canonicalChild);
      out.push(canonicalChild);
    }
  }
  return out;
}

export interface PluginHierarchyState {
  parentId: string | null;
  selfEnabled: boolean;
  effectiveEnabled: boolean;
  inheritedDisabled: boolean;
}

/**
 * Computes two-layer hierarchy state for a backend `PluginItem` (gracefully deriving
 * `parent_id`, `self_enabled`, and `effective_enabled` when older backends omit them).
 */
export function resolveBackendPluginHierarchy(
  plugin: PluginItem,
  allPlugins: readonly PluginItem[],
): PluginHierarchyState {
  const parentId = resolvePluginParentId(plugin.id, plugin.parent_id);
  const selfEnabled =
    typeof plugin.self_enabled === "boolean" ? plugin.self_enabled : Boolean(plugin.enabled);

  if (!parentId) {
    const effective =
      typeof plugin.effective_enabled === "boolean" ? plugin.effective_enabled : selfEnabled;
    return {
      parentId: null,
      selfEnabled,
      effectiveEnabled: effective,
      inheritedDisabled: false,
    };
  }

  const parentRec = allPlugins.find((p) => isSamePluginId(p.id, parentId));
  const parentEffective = parentRec
    ? typeof parentRec.effective_enabled === "boolean"
      ? parentRec.effective_enabled
      : Boolean(parentRec.enabled)
    : true;

  const effectiveEnabled =
    typeof plugin.effective_enabled === "boolean"
      ? plugin.effective_enabled && parentEffective
      : parentEffective && selfEnabled;

  return {
    parentId,
    selfEnabled,
    effectiveEnabled,
    inheritedDisabled: !parentEffective,
  };
}

export interface ParentChildPluginGroup {
  parent: StorePluginItem;
  children: StorePluginItem[];
}

/**
 * Groups core plugins into parent container groups (`core.chat`/`core.agent` and
 * `core.workspace`) + any remaining standalone items. Preserves order and supports
 * both backend-provided `parent_id` and static core hierarchy fallback.
 */
export function partitionParentChildCorePlugins(items: readonly StorePluginItem[]): {
  groups: ParentChildPluginGroup[];
  standalone: StorePluginItem[];
} {
  const byCanonicalId = new Map<string, StorePluginItem>();
  for (const item of items) {
    if (item.kind === "core") {
      byCanonicalId.set(normalizePluginAlias(item.id), item);
    }
  }

  const parentMap = new Map<string, ParentChildPluginGroup>();
  for (const parentKey of CORE_PARENT_ORDER) {
    const parentItem = byCanonicalId.get(parentKey);
    if (parentItem) {
      parentMap.set(parentKey, { parent: parentItem, children: [] });
    }
  }

  const consumed = new Set<string>();
  for (const group of parentMap.values()) {
    consumed.add(group.parent.id);
  }

  for (const item of items) {
    if (consumed.has(item.id)) continue;
    const parentId = resolvePluginParentId(item.id, item.parentId);
    if (parentId && parentMap.has(parentId)) {
      parentMap.get(parentId)!.children.push(item);
      consumed.add(item.id);
    }
  }

  const groups = Array.from(parentMap.values());
  const standalone = items.filter((item) => !consumed.has(item.id));
  return { groups, standalone };
}
