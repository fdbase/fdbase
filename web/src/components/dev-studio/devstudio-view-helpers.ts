import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { DevAppItem, DevAppKind } from "@/types";

import type { ToneBlocksDocument } from "./L1BlockComposer";

export type StudioTab =
  | "access"
  | "playground"
  | "webhooks"
  | "plugins"
  | "apps"
  | "skills_mcp"
  | "erp_compute"
  | "sqpkg";

export type StudioScope = "extensions" | "developer";

export type StudioSlice = "apps" | "skills" | "mcp" | "erp" | "nodes";

export const TAB_REQUIRED_SLICES: Partial<Record<StudioTab, ReadonlyArray<StudioSlice>>> = {
  apps: ["apps"],
  skills_mcp: ["skills", "mcp"],
  playground: ["mcp"],
  erp_compute: ["erp", "nodes"],
};

export const EXTENSIONS_TABS: ReadonlyArray<StudioTab> = ["plugins", "skills_mcp"];

export const DEVELOPER_TABS: ReadonlyArray<StudioTab> = [
  "apps",
  "access",
  "playground",
  "webhooks",
  "erp_compute",
  "sqpkg",
];

export const STUDIO_TAB_ORDER: ReadonlyArray<StudioTab> = [...EXTENSIONS_TABS, ...DEVELOPER_TABS];

export function resolveScopeForTab(t: StudioTab): StudioScope {
  return EXTENSIONS_TABS.includes(t) ? "extensions" : "developer";
}

export function nextSemver(current?: string): string {
  const clean = (current || "v1.0.0").trim();
  const match = clean.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return "v1.1.0";
  const prefix = clean.startsWith("v") ? "v" : "";
  return `${prefix}${match[1]}.${Number(match[2]) + 1}.0`;
}

export function appKindLabelKey(kind: DevAppKind): TranslationKey {
  switch (kind) {
    case "static_microapp":
      return "devStudio.apps.kind.static_microapp";
    case "container":
    case "container_fullstack":
      return "devStudio.apps.kind.container";
    case "first_party":
      return "devStudio.apps.kind.first_party";
    default:
      return "devStudio.apps.kind.view_app";
  }
}

export function extractL1DocFromApp(app: DevAppItem): ToneBlocksDocument {
  const releases = Array.isArray(app.releases)
    ? (app.releases as Array<{
        version?: string;
        artifact_payload?: Record<string, unknown>;
      }>)
    : [];
  const activeVer =
    (app as DevAppItem & { active_release_version?: string }).active_release_version ||
    app.current_version ||
    "";
  const activeRelease =
    (activeVer ? releases.find((r) => r.version === activeVer) : undefined) ??
    releases[releases.length - 1];

  const candidates: unknown[] = [
    activeRelease?.artifact_payload?.manifest_json,
    app.manifest_json,
    app.manifest_json?.tone_blocks,
  ];
  for (const cand of candidates) {
    if (cand && typeof cand === "object" && !Array.isArray(cand)) {
      const obj = cand as Record<string, unknown>;
      if (Array.isArray(obj.blocks)) {
        return {
          schemaVersion: typeof obj.schemaVersion === "string" ? obj.schemaVersion : "1.0",
          title: typeof obj.title === "string" && obj.title.trim() ? obj.title : app.name,
          blocks: obj.blocks as ToneBlocksDocument["blocks"],
        };
      }
    }
  }
  return {
    schemaVersion: "1.0",
    title: app.name,
    blocks: [],
  };
}
