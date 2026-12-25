import type { NavKey } from "../lib/navigation.ts";

const BASE_PROFILE_ALLOWED_NAVS: ReadonlySet<string> = new Set([
  "ontology",
  "spaces",
  "tables",
  "collab",
  "dev_studio",
  "approvals",
  "dashboard",
  "settings",
]);

const FDE_PROFILE_ALLOWED_NAVS: ReadonlySet<string> = new Set([
  ...BASE_PROFILE_ALLOWED_NAVS,
  "workflows",
  "git_kb",
  "kb_connectors",
]);

const EXTENSION_OR_PLUGIN_TO_NAV: Readonly<Record<string, string>> = Object.freeze({
  "builtin:hub": "hub",
  "ext-conversations": "hub",
  "mod-conversations": "hub",
  conversations: "hub",
  hub: "hub",
  "builtin:spaces": "spaces",
  "ext-vfs": "spaces",
  "mod-vfs": "spaces",
  vfs: "spaces",
  spaces: "spaces",
  "builtin:projects": "projects",
  "mod-projects": "projects",
  "ext-projects": "projects",
  projects: "projects",
  "builtin:tables": "tables",
  "mod-tables": "tables",
  "ext-tables": "tables",
  tables: "tables",
  "builtin:ontology": "ontology",
  "mod-ontology": "ontology",
  "ext-ontology": "ontology",
  ontology: "ontology",
  "mod-connectors": "ontology",
  "ext-connectors": "ontology",
  connectors: "ontology",
  "builtin:meetings": "meetings",
  "mod-meetings": "meetings",
  "ext-meetings": "meetings",
  meetings: "meetings",
  "builtin:calendar": "calendar",
  "mod-calendar": "calendar",
  "ext-calendar": "calendar",
  calendar: "calendar",
  "builtin:workflows": "workflows",
  "mod-workflows": "workflows",
  "ext-workflows": "workflows",
  workflows: "workflows",
  automations: "workflows",
  "builtin:dev_studio": "dev_studio",
  "mod-dev-studio": "dev_studio",
  "ext-dev-studio": "dev_studio",
  "dev-studio": "dev_studio",
  dev_studio: "dev_studio",
  devstudio: "dev_studio",
  "mod-collab": "collab",
  "ext-collab": "collab",
  collab: "collab",
  "mod-agent-rooms": "agent_rooms",
  "ext-agent-rooms": "agent_rooms",
  "ext-agentrooms": "agent_rooms",
  "agent-rooms": "agent_rooms",
  agent_rooms: "agent_rooms",
  agentrooms: "agent_rooms",
  "mod-channels": "channels",
  "ext-channels": "channels",
  channels: "channels",
  "mod-cloud-assets": "cloud_assets",
  "ext-cloud-assets": "cloud_assets",
  "ext-cloudassets": "cloud_assets",
  "cloud-assets": "cloud_assets",
  cloudassets: "cloud_assets",
  "mod-kb-connectors": "kb_connectors",
  "ext-kb-connectors": "kb_connectors",
  "kb-connectors": "kb_connectors",
  kbconnectors: "kb_connectors",
  "mod-git-kb": "git_kb",
  "ext-git-kb": "git_kb",
  "ext-git": "git_kb",
  "git-kb": "git_kb",
  gitkb: "git_kb",
});

/**
 * Infers the owning navigation/module key for non-route slots (`command.provider`,
 * `resource.drawer`, `hub.contextProvider`, etc.) that declare `extensionSlug`,
 * `extensionAliases`, or a builtin `pluginId` without an explicit `navKey`.
 */
export function inferProfileNavKeyFromExtension(
  extensionSlug?: string,
  extensionAliases?: ReadonlyArray<string>,
  pluginId?: string,
): string | undefined {
  const candidates: Array<string | undefined> = [
    extensionSlug,
    ...(extensionAliases ?? []),
    pluginId,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const raw = candidates[i]?.trim().toLowerCase();
    if (!raw) continue;
    const mapped = EXTENSION_OR_PLUGIN_TO_NAV[raw];
    if (mapped) return mapped;
  }
  return undefined;
}

/**
 * Evaluates whether a builtin slot/module is allowed under the active server profile.
 * Acts as a narrowing profile gate:
 * - `base`: pure Data Foundation + Studio (`ontology`, `spaces`, `tables`, `dev_studio`, core governance).
 * - `fde`: `base` + `workflows` (Fit-Out ready, zero heavy office suite clutter).
 * - `workspace` / `enterprise` / `minimal` / unset: returns `null` so existing manifest rules apply unchanged.
 */
export function isNavAllowedByDataProfile(
  profile: string,
  navKey: string | undefined,
  enabledExtensions: ReadonlySet<string>,
  extensionSlug?: string,
  extensionAliases?: ReadonlyArray<string>,
): boolean | null {
  if (!navKey) return null;
  const p = profile.trim().toLowerCase();
  if (p !== "base" && p !== "fde") return null;

  // Explicit extension activation in ui-manifest always overrides default profile gating.
  if (extensionSlug && enabledExtensions.has(extensionSlug)) return true;
  if (extensionAliases?.some((alias) => enabledExtensions.has(alias))) return true;

  const allowed = p === "base" ? BASE_PROFILE_ALLOWED_NAVS : FDE_PROFILE_ALLOWED_NAVS;
  return allowed.has(navKey);
}

/**
 * Returns the preferred landing nav for progressive Data Foundation profiles (`base` / `fde`),
 * or `null` to preserve legacy landing behavior (`hub` -> `ontology` -> `approvals` -> `dashboard` -> `settings`).
 */
export function resolveProfilePreferredNav(profile: string): NavKey | null {
  const p = profile.trim().toLowerCase();
  if (p === "base" || p === "fde") {
    return "ontology";
  }
  return null;
}
