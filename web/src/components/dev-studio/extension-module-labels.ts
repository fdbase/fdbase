import type { BuiltinModuleItem } from "../../api/extensions-control.ts";
import type { TranslationKey } from "../../lib/locales/zh-CN.ts";
import type { ExtensionCatalogItem } from "../../types/extensions.ts";

export type ModuleTranslateFn = (
  key: TranslationKey,
  vars?: Record<string, string | number>,
) => string;

const BUILTIN_MODULE_KEY_MAP: Readonly<Record<string, readonly [TranslationKey, TranslationKey]>> =
  {
    kb: ["ext.center.builtinMod.kb", "ext.center.builtinMod.kbDesc"],
    spaces: ["ext.center.builtinMod.kb", "ext.center.builtinMod.kbDesc"],
    tables: ["ext.center.builtinMod.tables", "ext.center.builtinMod.tablesDesc"],
    workflows: ["ext.center.builtinMod.workflows", "ext.center.builtinMod.workflowsDesc"],
    meetings: ["ext.center.builtinMod.meetings", "ext.center.builtinMod.meetingsDesc"],
    calendar: ["ext.center.builtinMod.calendar", "ext.center.builtinMod.calendarDesc"],
    projects: ["ext.center.builtinMod.projects", "ext.center.builtinMod.projectsDesc"],
    hub: ["ext.center.builtinMod.hub", "ext.center.builtinMod.hubDesc"],
    "hub-chat": ["ext.center.builtinMod.hub", "ext.center.builtinMod.hubDesc"],
    conversations: ["ext.center.builtinMod.hub", "ext.center.builtinMod.hubDesc"],
    rag: ["ext.center.builtinMod.rag", "ext.center.builtinMod.ragDesc"],
    ragpgvector: ["ext.center.builtinMod.rag", "ext.center.builtinMod.ragDesc"],
    refinery: ["ext.center.builtinMod.refinery", "ext.center.builtinMod.refineryDesc"],
    gitkb: ["ext.center.builtinMod.gitkb", "ext.center.builtinMod.gitkbDesc"],
    channels: ["ext.center.builtinMod.channels", "ext.center.builtinMod.channelsDesc"],
    cloudassets: ["ext.center.builtinMod.cloudassets", "ext.center.builtinMod.cloudassetsDesc"],
    agentrooms: ["ext.center.builtinMod.agentrooms", "ext.center.builtinMod.agentroomsDesc"],
    ontology: ["ext.center.builtinMod.ontology", "ext.center.builtinMod.ontologyDesc"],
    approvals: ["ext.center.builtinMod.approvals", "ext.center.builtinMod.approvalsDesc"],
    dashboard: ["ext.center.builtinMod.dashboard", "ext.center.builtinMod.dashboardDesc"],
  };

export function resolveBuiltinModuleLabel(
  slug: string,
  locale: string,
  t: ModuleTranslateFn,
  item?: Pick<BuiltinModuleItem, "name" | "name_zh">,
): string {
  const preferZh = locale === "zh-CN" || locale === "zh";
  if (preferZh && item?.name_zh?.trim()) return item.name_zh.trim();
  const normalized = slug.trim().toLowerCase();
  const mapped = BUILTIN_MODULE_KEY_MAP[normalized];
  if (mapped) return t(mapped[0]);
  if (item?.name?.trim()) return item.name.trim();
  return slug;
}

export function resolveBuiltinModuleDesc(
  slug: string,
  locale: string,
  t: ModuleTranslateFn,
  item?: Pick<BuiltinModuleItem, "description" | "description_zh">,
): string {
  const preferZh = locale === "zh-CN" || locale === "zh";
  if (preferZh && item?.description_zh?.trim()) return item.description_zh.trim();
  const normalized = slug.trim().toLowerCase();
  const mapped = BUILTIN_MODULE_KEY_MAP[normalized];
  if (mapped) return t(mapped[1]);
  if (item?.description?.trim()) return item.description.trim();
  return "";
}

export function hasRegistryArtifacts(item: ExtensionCatalogItem): boolean {
  const art = item.artifacts;
  if (!art) return false;
  if (art.fdbpkg?.url || art.theme_json?.url || art.oci?.image) return true;
  if (art.fdbpkg_by_arch && Object.keys(art.fdbpkg_by_arch).length > 0) return true;
  return false;
}

export function isCatalogItemInstalled(item: ExtensionCatalogItem): boolean {
  if (typeof item.installed === "boolean") return item.installed;
  if (item.category === "connector" || item.category === "sidecar") {
    return Boolean(item.connected || item.enabled);
  }
  if (item.category === "channel") {
    return Boolean(item.connected || (item.configured_count ?? 0) > 0);
  }
  return Boolean(item.enabled);
}

export function canRegistryInstallItem(item: ExtensionCatalogItem): boolean {
  if (item.category === "module" || item.category === "skill" || item.category === "mcp") {
    return false;
  }
  if (isCatalogItemInstalled(item)) return false;
  if (hasRegistryArtifacts(item)) return true;
  return (
    item.species === "plugin" ||
    item.species === "template" ||
    item.species === "theme" ||
    item.category === "connector" ||
    item.category === "sidecar" ||
    item.category === "theme"
  );
}

export function canRegistryUninstallItem(item: ExtensionCatalogItem): boolean {
  if (item.category === "module" || item.category === "skill" || item.category === "mcp") {
    return false;
  }
  return isCatalogItemInstalled(item);
}
