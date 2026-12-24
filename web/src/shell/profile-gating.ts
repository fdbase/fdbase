import type { NavKey } from "../lib/navigation.ts";

const BASE_PROFILE_ALLOWED_NAVS: ReadonlySet<string> = new Set([
  "ontology",
  "spaces",
  "tables",
  "dev_studio",
  "approvals",
  "dashboard",
  "settings",
]);

const FDE_PROFILE_ALLOWED_NAVS: ReadonlySet<string> = new Set([
  ...BASE_PROFILE_ALLOWED_NAVS,
  "workflows",
]);

/**
 * Evaluates whether a builtin navigation route is enabled under the active server profile.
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
 * or `null` to preserve legacy landing behavior (`hub` -> `approvals` -> `dashboard` -> `settings`).
 */
export function resolveProfilePreferredNav(profile: string): NavKey | null {
  const p = profile.trim().toLowerCase();
  if (p === "base" || p === "fde") {
    return "ontology";
  }
  return null;
}
